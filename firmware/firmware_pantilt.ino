// Base Pan/Tilt — firmware con Wi-Fi (PELN 547551)
// Parte de sketch_nov25a: mismo protocolo de texto por USB y por WebSocket (puerto 81).
//
//   P<grados>       mueve el pan a un ángulo             -> OK P <g>
//   T<grados>       mueve el tilt a un ángulo            -> OK T <g>
//   C               centra ambos ejes                    -> OK P 0.0 / OK T 0.0
//   V<pasos/s>      velocidad máxima (50–3000)           -> OK V <v>
//   J<x> <y>        movimiento continuo, x e y de -100 a 100 (sin respuesta).
//                   El panel lo manda mientras se mantiene apretada una flecha.
//                   Hay que repetirlo al menos cada 400 ms mientras se mueve;
//                   si deja de llegar, la base se detiene sola.
//   ?               posición actual                      -> POS P <g> T <g>
//   W               estado de la red                     -> WIFI <modo> <ip>
//   B               batería                              -> BAT <voltios> <porcentaje>, o BAT ERR
//   RED <nombre>;<clave>   (solo por USB) guarda la red Wi-Fi y reinicia
//   RED             muestra qué red tiene guardada
//   RED -           olvida la red guardada y vuelve a la del código
//
// Librerías: SCServo (ya instalada). El WebSocket va en ws_simple.h, sin librerías extra.

#include <WiFi.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <SCServo.h>
#include <stdarg.h>
#include "ws_simple.h"

// ---------- Red ----------
// Dos formas de darle la red Wi-Fi (debe ser de 2,4 GHz):
//   a) escribirla aquí antes de cargar el programa, o
//   b) cargarlo tal cual y escribir en el Monitor Serie:  RED MiRed;MiClave
//      Queda guardada en la memoria del ESP32 y tiene prioridad sobre lo de aquí.
const char *WIFI_RED   = "NOMBRE_DE_LA_RED";
const char *WIFI_CLAVE = "CLAVE_DE_LA_RED";
const char *NOMBRE_BASE = "pantilt-1";         // nombre en la red: pantilt-1.local
// Si no logra entrar a la red en 15 s, crea su propia red con este nombre y clave
// y sigue intentando entrar a la red cada minuto:
const char *CLAVE_RED_PROPIA = "pantilt123";   // mínimo 8 caracteres

Preferences memoria;
String redElegida, claveElegida;
bool redPropia = false;
unsigned long ultimoIntento = 0;
const unsigned long REINTENTO_RED = 60000;     // ms entre intentos mientras usa su propia red

// ---------- Servos ----------
SMS_STS st;
const int ID_PAN  = 2;
const int ID_TILT = 1;

const float PASOS_POR_GRADO = 4096.0 / 360.0;
const int PAN_CENTRO  = 2048;
const int TILT_CENTRO = 1661;

const float PAN_MIN  = -180, PAN_MAX  = 180;
const float TILT_MIN = -45,  TILT_MAX = 45;      // provisorio: ajustar con la mecánica

int velocidad = 400;      // pasos por segundo (también es la velocidad máxima del mando)
const int ACEL = 50;

// ---------- Batería ----------
// El voltaje se lee de los propios servos (registro 62, en décimas de volt), que van
// directo al pack 3S. No necesita divisor de voltaje ni cables extra.
// Si el multímetro marca distinto en los bornes del pack, corrige aquí la diferencia
// (por ejemplo, si el multímetro dice 12,1 y el panel 11,9, pon 0.2):
const float BAT_CORRECCION = 0.0;
const unsigned long BAT_PERIODO = 2000;   // ms entre lecturas
float batVoltios = -1;                     // promedio móvil; -1 = sin lectura
unsigned long ultimaBat = 0;
// Curva de descarga de una celda de ion-litio (NCR18650B) en reposo, de 0 a 100 % en pasos de 5 %
const float CELDA_V[21] = { 3.27, 3.61, 3.69, 3.71, 3.73, 3.75, 3.77, 3.79, 3.80, 3.82, 3.84,
                            3.85, 3.87, 3.91, 3.95, 3.98, 4.02, 4.08, 4.11, 4.15, 4.20 };
const int CELDAS = 3;

// ---------- Movimiento continuo ----------
bool  mandoActivo = false;
float tasaPan = 0, tasaTilt = 0;     // -1..1
float objPan = 0, objTilt = 0;       // objetivo integrado, en grados
unsigned long ultimoMando = 0;
unsigned long ultimoPaso = 0;
const unsigned long MANDO_TIEMPO_MUERTO = 400;   // ms sin órdenes J -> se detiene
const unsigned long MANDO_PERIODO = 20;          // ms entre actualizaciones

WsSimple ws(81);

// ---------- Respuestas: van a quien mandó la orden ----------
int origen = -1;   // -1 = USB, 0..n = cliente WebSocket

void responder(const char *formato, ...) {
  char s[80];
  va_list args;
  va_start(args, formato);
  vsnprintf(s, sizeof(s), formato, args);
  va_end(args);
  if (origen < 0) Serial.println(s);
  else ws.enviar(origen, s);
}

// ---------- Conversión ----------
int gradosAPasos(float grados, int centro) {
  int p = centro + (int)lround(grados * PASOS_POR_GRADO);
  return constrain(p, 0, 4095);
}

float pasosAGrados(int pasos, int centro) {
  return (pasos - centro) / PASOS_POR_GRADO;
}

// ---------- Movimiento ----------
void moverPan(float g, int vel) {
  g = constrain(g, PAN_MIN, PAN_MAX);
  objPan = g;
  st.WritePosEx(ID_PAN, gradosAPasos(g, PAN_CENTRO), vel, ACEL);
}

void moverTilt(float g, int vel) {
  g = constrain(g, TILT_MIN, TILT_MAX);
  objTilt = g;
  st.WritePosEx(ID_TILT, gradosAPasos(g, TILT_CENTRO), vel, ACEL);
}

void reportar() {
  int pp = st.ReadPos(ID_PAN);
  int pt = st.ReadPos(ID_TILT);
  if (pp < 0 || pt < 0) { responder("ERR lectura"); return; }
  responder("POS P %.1f T %.1f", pasosAGrados(pp, PAN_CENTRO), pasosAGrados(pt, TILT_CENTRO));
}

int bateriaPorcentaje(float voltios) {
  float c = voltios / CELDAS;
  if (c <= CELDA_V[0]) return 0;
  if (c >= CELDA_V[20]) return 100;
  int i = 1;
  while (c > CELDA_V[i]) i++;
  return (int)lround(5 * (i - 1) + 5 * (c - CELDA_V[i - 1]) / (CELDA_V[i] - CELDA_V[i - 1]));
}

void medirBateria() {
  if (millis() - ultimaBat < BAT_PERIODO) return;
  ultimaBat = millis();
  // el servo que está quieto carga menos el pack: se usa la lectura más alta
  int m = max(st.ReadVoltage(ID_PAN), st.ReadVoltage(ID_TILT));
  if (m <= 0) { batVoltios = -1; return; }
  float v = m / 10.0 + BAT_CORRECCION;
  batVoltios = batVoltios < 0 ? v : batVoltios * 0.8 + v * 0.2;
}

void detenerMando() {
  // No se manda nada más: el servo llega al último objetivo, que va apenas
  // delante de él, y frena con su propia rampa de aceleración.
  mandoActivo = false;
  tasaPan = tasaTilt = 0;
}

void ordenMando(int x, int y) {
  x = constrain(x, -100, 100);
  y = constrain(y, -100, 100);
  if (x == 0 && y == 0) { detenerMando(); return; }
  if (!mandoActivo) {
    // parte desde donde está el servo, no desde el último objetivo
    int pp = st.ReadPos(ID_PAN);
    int pt = st.ReadPos(ID_TILT);
    if (pp >= 0) objPan  = pasosAGrados(pp, PAN_CENTRO);
    if (pt >= 0) objTilt = pasosAGrados(pt, TILT_CENTRO);
    ultimoPaso = millis();
    mandoActivo = true;
  }
  tasaPan  = x / 100.0;
  tasaTilt = y / 100.0;
  ultimoMando = millis();
}

void actualizarMando() {
  if (!mandoActivo) return;
  unsigned long ahora = millis();
  if (ahora - ultimoMando > MANDO_TIEMPO_MUERTO) { detenerMando(); return; }
  if (ahora - ultimoPaso < MANDO_PERIODO) return;
  float dt = (ahora - ultimoPaso) / 1000.0;
  ultimoPaso = ahora;

  float vmax = velocidad / PASOS_POR_GRADO;   // grados por segundo
  if (tasaPan != 0) {
    float g = constrain(objPan + tasaPan * vmax * dt, PAN_MIN, PAN_MAX);
    moverPan(g, max(50, (int)(fabs(tasaPan) * velocidad)));
  }
  if (tasaTilt != 0) {
    float g = constrain(objTilt + tasaTilt * vmax * dt, TILT_MIN, TILT_MAX);
    moverTilt(g, max(50, (int)(fabs(tasaTilt) * velocidad)));
  }
}

// ---------- Red guardada ----------
void ordenRed(const char *args) {
  if (origen >= 0) { responder("ERR la red solo se cambia por USB"); return; }
  while (*args == ' ') args++;

  if (*args == '\0') {
    memoria.begin("red", true);
    String r = memoria.getString("nombre", "");
    memoria.end();
    if (r.length()) Serial.printf("RED guardada: %s\n", r.c_str());
    else Serial.printf("RED sin guardar; usa la del código: %s\n", WIFI_RED);
    return;
  }

  if (strcmp(args, "-") == 0) {
    memoria.begin("red", false);
    memoria.clear();
    memoria.end();
    Serial.println("OK RED olvidada, reiniciando...");
  } else {
    const char *sep = strchr(args, ';');
    if (!sep || sep == args) { Serial.println("ERR escribe: RED nombre;clave"); return; }
    String nombre = String(args).substring(0, sep - args);
    String clave = String(sep + 1);
    nombre.trim();
    if (clave.length() > 0 && clave.length() < 8) { Serial.println("ERR la clave Wi-Fi tiene al menos 8 caracteres"); return; }
    memoria.begin("red", false);
    memoria.putString("nombre", nombre);
    memoria.putString("clave", clave);
    memoria.end();
    Serial.printf("OK RED %s guardada, reiniciando...\n", nombre.c_str());
  }
  Serial.flush();
  delay(300);
  ESP.restart();
}

// ---------- Órdenes ----------
void procesar(const char *linea) {
  if (strncasecmp(linea, "RED", 3) == 0 && (linea[3] == '\0' || linea[3] == ' ')) {
    ordenRed(linea + 3);
    return;
  }
  char cmd = toupper(linea[0]);
  float valor = atof(linea + 1);

  switch (cmd) {
    case 'P': detenerMando(); moverPan(valor, velocidad);  responder("OK P %.1f", objPan);  break;
    case 'T': detenerMando(); moverTilt(valor, velocidad); responder("OK T %.1f", objTilt); break;
    case 'C':
      detenerMando();
      moverPan(0, velocidad);  responder("OK P 0.0");
      moverTilt(0, velocidad); responder("OK T 0.0");
      break;
    case 'V':
      velocidad = constrain((int)valor, 50, 3000);
      responder("OK V %d", velocidad);
      break;
    case 'J': {
      int x = 0, y = 0;
      sscanf(linea + 1, "%d %d", &x, &y);
      ordenMando(x, y);
      break;
    }
    case '?': reportar(); break;
    case 'B':
      if (batVoltios < 0) responder("BAT ERR");
      else responder("BAT %.1f %d", batVoltios, bateriaPorcentaje(batVoltios));
      break;
    case 'W':
      if (WiFi.status() == WL_CONNECTED) responder("WIFI conectada %s", WiFi.localIP().toString().c_str());
      else if (redPropia) responder("WIFI propia %s", WiFi.softAPIP().toString().c_str());
      else responder("WIFI desconectada 0.0.0.0");
      break;
    default: responder("ERR comando"); break;
  }
}

void alRecibirWs(int cliente, const char *texto) {
  origen = cliente;
  procesar(texto);
  origen = -1;
}

void alConectarWs(int cliente) {
  ws.enviar(cliente, "LISTO");
}

// ---------- Red ----------
void cargarRed() {
  memoria.begin("red", true);
  redElegida = memoria.getString("nombre", "");
  claveElegida = memoria.getString("clave", "");
  memoria.end();
  if (redElegida.length() == 0) {
    redElegida = WIFI_RED;
    claveElegida = WIFI_CLAVE;
  }
}

bool hayRedConfigurada() {
  return redElegida.length() > 0 && redElegida != "NOMBRE_DE_LA_RED";
}

void crearRedPropia() {
  redPropia = true;
  // AP + STA: la base atiende en su propia red y, a la vez, puede seguir buscando la red de la iglesia
  WiFi.mode(hayRedConfigurada() ? WIFI_AP_STA : WIFI_AP);
  WiFi.softAP(NOMBRE_BASE, CLAVE_RED_PROPIA);
  Serial.printf("WIFI propia %s (red \"%s\", clave \"%s\")\n",
                WiFi.softAPIP().toString().c_str(), NOMBRE_BASE, CLAVE_RED_PROPIA);
  if (!hayRedConfigurada()) Serial.println("Para usar la red del lugar, escribe:  RED nombre;clave");
  ultimoIntento = millis();
}

void iniciarRed() {
  cargarRed();
  WiFi.setHostname(NOMBRE_BASE);
  WiFi.persistent(false);            // la red la guarda este programa, no el núcleo

  if (!hayRedConfigurada()) {
    Serial.println("No hay una red Wi-Fi configurada.");
    crearRedPropia();
  } else {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);     // si se corta la red durante el culto, vuelve sola
    WiFi.begin(redElegida.c_str(), claveElegida.c_str());
    Serial.printf("Conectando a %s", redElegida.c_str());
    unsigned long t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) {
      delay(300);
      Serial.print('.');
    }
    Serial.println();

    if (WiFi.status() == WL_CONNECTED) {
      WiFi.setSleep(false);          // sin ahorro de energía: menos latencia
      Serial.printf("WIFI conectada %s\n", WiFi.localIP().toString().c_str());
    } else {
      Serial.printf("No se pudo entrar a \"%s\". Revisa el nombre y la clave, y que sea de 2,4 GHz.\n",
                    redElegida.c_str());
      crearRedPropia();
    }
  }

  if (MDNS.begin(NOMBRE_BASE)) {
    MDNS.addService("ws", "tcp", 81);
    Serial.printf("Nombre en la red: %s.local\n", NOMBRE_BASE);
  }
  ws.alRecibir(alRecibirWs);
  ws.alConectar(alConectarWs);
  ws.begin();
  Serial.println("WebSocket en el puerto 81");
}

// Mientras usa su propia red, vuelve a buscar la red del lugar cada minuto
// (por ejemplo, si la base encendió antes que el router). No lo intenta con
// alguien conectado al panel, porque la búsqueda corta su conexión un momento.
void vigilarRed() {
  if (!redPropia || !hayRedConfigurada()) return;
  if (WiFi.status() == WL_CONNECTED) {
    redPropia = false;
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    MDNS.end();                      // que pantilt-1.local apunte a la nueva dirección
    if (MDNS.begin(NOMBRE_BASE)) MDNS.addService("ws", "tcp", 81);
    Serial.printf("WIFI conectada %s\n", WiFi.localIP().toString().c_str());
    return;
  }
  if (millis() - ultimoIntento < REINTENTO_RED || ws.clientesAbiertos() > 0) return;
  ultimoIntento = millis();
  WiFi.begin(redElegida.c_str(), claveElegida.c_str());
}

void setup() {
  Serial.begin(115200);
  Serial2.begin(1000000, SERIAL_8N1, 16, 17);
  st.pSerial = &Serial2;
  delay(1000);
  iniciarRed();
  Serial.println("LISTO");
}

char buf[112];   // cabe "RED " + nombre (32) + ";" + clave (63)
int n = 0;

void loop() {
  // órdenes por USB
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (n > 0) { buf[n] = '\0'; origen = -1; procesar(buf); n = 0; }
    } else if (n < (int)sizeof(buf) - 1) {
      buf[n++] = c;
    }
  }
  // órdenes por Wi-Fi
  ws.loop();
  // movimiento continuo del mando
  actualizarMando();
  medirBateria();
  vigilarRed();
}
