// Servidor WebSocket mínimo para ESP32, sin librerías externas.
// Solo lo necesario para el panel: mensajes de texto cortos (< 126 bytes),
// ping/pong y cierre. Hasta WS_MAX_CLIENTES conexiones simultáneas.
#pragma once
#include <WiFi.h>
#include <base64.h>
#include "mbedtls/sha1.h"

#ifndef WS_MAX_CLIENTES
#define WS_MAX_CLIENTES 4
#endif

class WsSimple {
public:
  typedef void (*Manejador)(int cliente, const char *texto);

  explicit WsSimple(uint16_t puerto) : servidor(puerto) {}

  void begin() {
    servidor.begin();
    servidor.setNoDelay(true);
  }

  void alRecibir(Manejador m) { manejador = m; }
  void alConectar(void (*m)(int)) { conectado = m; }

  void loop() {
    // conexiones nuevas
    WiFiClient nuevo = servidor.accept();
    if (nuevo) {
      int libre = -1;
      for (int i = 0; i < WS_MAX_CLIENTES; i++)
        if (!clientes[i].connected()) { libre = i; break; }
      if (libre < 0) {
        nuevo.stop();
      } else {
        clientes[libre] = nuevo;
        clientes[libre].setNoDelay(true);
        abierto[libre] = false;
        encabezado[libre] = "";
        n[libre] = 0;
      }
    }

    for (int i = 0; i < WS_MAX_CLIENTES; i++) {
      WiFiClient &c = clientes[i];
      if (!c.connected()) { abierto[i] = false; continue; }
      if (!abierto[i]) leerSaludo(i);
      else leerTramas(i);
    }
  }

  void enviar(int i, const char *texto) {
    if (i < 0 || i >= WS_MAX_CLIENTES || !abierto[i] || !clientes[i].connected()) return;
    size_t largo = strlen(texto);
    if (largo > 1000) largo = 1000;
    uint8_t trama[1004];
    size_t h = 0;
    trama[h++] = 0x81;                       // FIN + texto
    if (largo < 126) {
      trama[h++] = (uint8_t)largo;
    } else {
      trama[h++] = 126;
      trama[h++] = (uint8_t)(largo >> 8);
      trama[h++] = (uint8_t)(largo & 0xFF);
    }
    memcpy(trama + h, texto, largo);
    clientes[i].write(trama, h + largo);
  }

  void difundir(const char *texto) {
    for (int i = 0; i < WS_MAX_CLIENTES; i++) enviar(i, texto);
  }

  int clientesAbiertos() {
    int k = 0;
    for (int i = 0; i < WS_MAX_CLIENTES; i++) if (abierto[i] && clientes[i].connected()) k++;
    return k;
  }

private:
  WiFiServer servidor;
  WiFiClient clientes[WS_MAX_CLIENTES];
  bool abierto[WS_MAX_CLIENTES] = {};
  String encabezado[WS_MAX_CLIENTES];
  uint8_t buf[WS_MAX_CLIENTES][140];
  size_t n[WS_MAX_CLIENTES] = {};
  Manejador manejador = nullptr;
  void (*conectado)(int) = nullptr;

  void leerSaludo(int i) {
    WiFiClient &c = clientes[i];
    while (c.available()) {
      encabezado[i] += (char)c.read();
      if (encabezado[i].length() > 1500) { c.stop(); return; }
    }
    if (encabezado[i].indexOf("\r\n\r\n") < 0) return;

    // busca la clave sin distinguir mayúsculas
    String bajo = encabezado[i];
    bajo.toLowerCase();
    int k = bajo.indexOf("sec-websocket-key:");
    if (k < 0) {
      c.print("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      c.stop();
      return;
    }
    int fin = encabezado[i].indexOf("\r\n", k);
    String clave = encabezado[i].substring(k + 18, fin);
    clave.trim();
    clave += "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    uint8_t hash[20];
    mbedtls_sha1((const unsigned char *)clave.c_str(), clave.length(), hash);
    String acepta = base64::encode(hash, 20);

    c.print("HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: ");
    c.print(acepta);
    c.print("\r\n\r\n");
    abierto[i] = true;
    encabezado[i] = "";
    n[i] = 0;
    if (conectado) conectado(i);
  }

  void leerTramas(int i) {
    WiFiClient &c = clientes[i];
    while (c.available() && n[i] < sizeof(buf[i])) buf[i][n[i]++] = c.read();

    for (;;) {
      uint8_t *b = buf[i];
      if (n[i] < 2) return;
      uint8_t op = b[0] & 0x0F;
      bool conMascara = b[1] & 0x80;
      size_t largo = b[1] & 0x7F;
      size_t h = 2;
      if (largo == 126) {
        if (n[i] < 4) return;
        largo = ((size_t)b[2] << 8) | b[3];
        h = 4;
      } else if (largo == 127) {
        c.stop(); abierto[i] = false; return;     // demasiado grande para este servidor
      }
      if (conMascara) h += 4;
      if (h + largo > sizeof(buf[i])) { c.stop(); abierto[i] = false; return; }
      if (n[i] < h + largo) return;                // trama incompleta

      uint8_t *datos = b + h;
      if (conMascara) {
        uint8_t *m = b + h - 4;
        for (size_t j = 0; j < largo; j++) datos[j] ^= m[j & 3];
      }

      if (op == 0x1) {                             // texto: una o varias líneas
        char texto[136];
        memcpy(texto, datos, largo);
        texto[largo] = '\0';
        char *resto = texto;
        char *linea;
        while ((linea = strtok_r(resto, "\r\n", &resto)) != nullptr)
          if (*linea && manejador) manejador(i, linea);
      } else if (op == 0x8) {                      // cierre
        uint8_t cierre[2] = {0x88, 0x00};
        c.write(cierre, 2);
        c.stop();
        abierto[i] = false;
        n[i] = 0;
        return;
      } else if (op == 0x9) {                      // ping -> pong
        uint8_t pong[130];
        pong[0] = 0x8A;
        pong[1] = (uint8_t)largo;
        memcpy(pong + 2, datos, largo);
        c.write(pong, 2 + largo);
      }

      size_t usado = h + largo;
      memmove(b, b + usado, n[i] - usado);
      n[i] -= usado;
    }
  }
};
