/* Panel de cámaras robotizadas Pan/Tilt (PELN 547551).
 *
 * Habla el protocolo de texto del firmware (firmware_pantilt.ino), una orden por línea:
 *   J<x> <y>    movimiento continuo, x e y de -100 a 100. Se repite mientras se mantiene
 *               apretada una flecha; si deja de llegar 400 ms, la base se detiene sola.
 *   P<g> T<g>   ir a un ángulo (posiciones guardadas)   ->  OK P <g> / OK T <g>
 *   C           volver al centro                        ->  OK P 0.0 / OK T 0.0
 *   V<pasos/s>  velocidad máxima                        ->  OK V <v>
 *   ?           posición actual                         ->  POS P <g> T <g>
 *   B           batería (leída de los servos)           ->  BAT <voltios> <porcentaje> / BAT ERR
 *
 * Transportes: Wi-Fi (WebSocket), simulación y cable USB (Web Serial, solo Chrome/Edge).
 * La imagen del teléfono llega a OBS con VDO.Ninja, y se agrega a la escena con obs-websocket.
 */
'use strict';

// ---------------------------------------------------------------- constantes

const PASOS_POR_GRADO = 4096 / 360;
const ACEL_FIRMWARE = 50;                      // ACC del firmware; Feetech lo cuenta en 100 pasos/s²
const VELOCIDADES = { lenta: 150, normal: 400, rapida: 900 };   // pasos/s: ~13, 35 y 79 °/s
const MANDO_REPETIR_MS = 100;                  // el firmware se detiene si pasan 400 ms sin J
const INTERVALO_SONDEO_MS = 200;
const INTERVALO_BATERIA_MS = 5000;
const BATERIA_BAJA = 20;                       // %: aviso ámbar
const BATERIA_CRITICA = 10;                    // %: aviso rojo
const MAX_PRESETS = 12;
const CLAVE_ALMACEN = 'panTilt.panel.v2';
const PUERTO_OBS = 4455;
const FPS_CAMARA = 60;                         // OBS está a 60; el teléfono baja solo a 30 si no puede
const KBPS_CAMARA = 6000;                      // 1080p60 en la red local

const LIMITES_FIRMWARE = { panMin: -180, panMax: 180, tiltMin: -45, tiltMax: 45 };

// ---------------------------------------------------------------- utilidades

const $ = (sel) => document.querySelector(sel);
const limitar = (v, a, b) => Math.min(b, Math.max(a, v));
const gradosPorSegundo = (pasos) => pasos / PASOS_POR_GRADO;

function fmtGrados(v) {
  const r = Math.round(v * 10) / 10;
  const signo = r > 0 ? '+' : r < 0 ? '−' : '';
  return signo + Math.abs(r).toFixed(1).replace('.', ',') + '°';
}

function idAleatorio(n = 10) {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  const v = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(v, (b) => abc[b % abc.length]).join('');
}

const hora = () => new Date().toLocaleTimeString('es-CL', { hour12: false });

// ---------------------------------------------------------------- almacenamiento

function camaraNueva(n) {
  return {
    id: 'b' + idAleatorio(8),
    nombre: 'Cámara ' + n,
    tipo: 'ws',
    host: n === 1 ? 'pantilt-1.local' : '',
    puerto: 81,
    ...LIMITES_FIRMWARE,
    invPan: false,
    invTilt: false,
    vel: 'normal',
    presets: [],
    camaraId: idAleatorio(),
  };
}

function cargar() {
  try {
    const d = JSON.parse(localStorage.getItem(CLAVE_ALMACEN));
    if (d && Array.isArray(d.bases) && d.bases.length) return d;
  } catch { /* datos dañados: se parte de cero */ }
  const b = camaraNueva(1);
  return { bases: [b], activa: b.id, obsClave: '' };
}

const almacen = cargar();
const guardar = () => localStorage.setItem(CLAVE_ALMACEN, JSON.stringify(almacen));

// ---------------------------------------------------------------- transportes

/** Imita el firmware con dos servos: rampa trapezoidal, velocidad y mando analógico. */
class ConexionSimulada {
  constructor(cfg, ev) {
    this.cfg = cfg;
    this.ev = ev;
    this.ejes = { p: { pos: 0, obj: 0, v: 0, vlim: null }, t: { pos: 0, obj: 0, v: 0, vlim: null } };
    this.velocidad = 400;
    this.joy = null;
    this.bateria = 86;                         // %; baja 1 % cada 90 s
  }
  abrir() {
    setTimeout(() => {
      let antes = performance.now();
      this.reloj = setInterval(() => {
        const ahora = performance.now();
        this.paso((ahora - antes) / 1000, ahora);
        antes = ahora;
      }, 20);
      this.ev.abierta();
      this.ev.linea('LISTO');
    }, 120);
  }
  paso(dt, ahora) {
    this.bateria = Math.max(0, this.bateria - dt / 90);
    const vmax = gradosPorSegundo(this.velocidad);
    const a = gradosPorSegundo(ACEL_FIRMWARE * 100);
    const c = this.cfg;
    if (this.joy && ahora - this.joy.en > 400) this.joy = null;   // tiempo muerto, como el firmware
    if (this.joy) {
      const lims = { p: [c.panMin, c.panMax], t: [c.tiltMin, c.tiltMax] };
      for (const k of ['p', 't']) {
        const tasa = this.joy[k];
        if (!tasa) continue;
        const e = this.ejes[k];
        e.obj = limitar(e.obj + tasa * vmax * dt, ...lims[k]);
        e.vlim = Math.abs(tasa) * vmax;
      }
    }
    for (const e of Object.values(this.ejes)) {
      const lim = e.vlim || vmax;
      const d = e.obj - e.pos;
      const vObj = Math.sign(d) * Math.min(lim, Math.sqrt(2 * a * Math.abs(d)));
      const frenando = Math.sign(vObj) === Math.sign(e.v) && Math.abs(vObj) < Math.abs(e.v);
      if (frenando) e.v = vObj;
      else e.v = e.v < vObj ? Math.min(vObj, e.v + a * dt) : Math.max(vObj, e.v - a * dt);
      e.pos += e.v * dt;
      if (Math.abs(e.obj - e.pos) < 0.05 && Math.abs(e.v) <= a * dt) { e.pos = e.obj; e.v = 0; }
    }
  }
  enviar(linea) { setTimeout(() => this.procesar(linea), 3 + Math.random() * 9); }
  procesar(linea) {
    const cmd = linea[0].toUpperCase();
    const valor = parseFloat(linea.slice(1));
    const c = this.cfg, E = this.ejes;
    const r = (s) => this.ev.linea(s);
    const fijo = () => { this.joy = null; E.p.vlim = E.t.vlim = null; };
    switch (cmd) {
      case 'P': fijo(); E.p.obj = limitar(valor, c.panMin, c.panMax); r(`OK P ${E.p.obj.toFixed(1)}`); break;
      case 'T': fijo(); E.t.obj = limitar(valor, c.tiltMin, c.tiltMax); r(`OK T ${E.t.obj.toFixed(1)}`); break;
      case 'C': fijo(); E.p.obj = 0; E.t.obj = 0; r('OK P 0.0'); r('OK T 0.0'); break;
      case 'V': this.velocidad = limitar(Math.round(valor), 50, 3000); r(`OK V ${this.velocidad}`); break;
      case 'J': {
        const [x, y] = linea.slice(1).trim().split(/\s+/).map(Number);
        if (!x && !y) { this.joy = null; break; }
        if (!this.joy) { E.p.obj = E.p.pos; E.t.obj = E.t.pos; }
        this.joy = { p: limitar(x, -100, 100) / 100, t: limitar(y, -100, 100) / 100, en: performance.now() };
        break;
      }
      case '?': r(`POS P ${E.p.pos.toFixed(1)} T ${E.t.pos.toFixed(1)}`); break;
      case 'B': {
        const celda = 3.27 + (4.2 - 3.27) * Math.pow(this.bateria / 100, 0.6);   // aproximado
        r(`BAT ${(celda * 3).toFixed(1)} ${Math.round(this.bateria)}`);
        break;
      }
      default: r('ERR comando');
    }
  }
  cerrar() { clearInterval(this.reloj); this.ev.cerrada(false); }
}

/** Base real por Wi-Fi: ws://<dirección>:<puerto>/ con las mismas líneas de texto. */
class ConexionWebSocket {
  constructor(cfg, ev) { this.cfg = cfg; this.ev = ev; this.manual = false; }
  abrir() {
    this.manual = false;
    let ws;
    try { ws = new WebSocket(`ws://${this.cfg.host}:${this.cfg.puerto}/`); }
    catch { this.ev.cerrada(false, 'La dirección de la base no es válida. Revísala en Ajustes.'); return; }
    this.ws = ws;
    ws.onopen = () => this.ev.abierta();
    ws.onmessage = (m) => String(m.data).split(/\r?\n/).forEach((l) => l.trim() && this.ev.linea(l.trim()));
    ws.onclose = () => this.ev.cerrada(!this.manual);
  }
  enviar(linea) { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(linea); }
  cerrar() { this.manual = true; if (this.ws) this.ws.close(); }
}

/** Base conectada por cable USB (Web Serial; Chrome o Edge, no OBS). Útil en el banco de pruebas. */
class ConexionSerie {
  constructor(cfg, ev) { this.cfg = cfg; this.ev = ev; this.manual = false; }
  static disponible() { return 'serial' in navigator; }
  async abrir(puertoConocido) {
    this.manual = false;
    if (!ConexionSerie.disponible()) { this.ev.cerrada(false, 'Este programa no permite cable USB. Usa Wi-Fi, o abre el panel en Chrome o Edge.'); return; }
    try {
      this.puerto = puertoConocido || await navigator.serial.requestPort();
      await this.puerto.open({ baudRate: 115200 });
    } catch (e) {
      this.ev.cerrada(false, e && e.name === 'NotFoundError' ? 'No se eligió ningún puerto.'
        : 'No se pudo abrir el puerto. Cierra el monitor serie de Arduino y vuelve a intentar.');
      return;
    }
    const cod = new TextEncoder();
    this.escritor = this.puerto.writable.getWriter();
    this.enviarBytes = (s) => this.escritor.write(cod.encode(s));
    this.ev.abierta();
    this.leer();
  }
  async leer() {
    const dec = new TextDecoderStream();
    this.tubo = this.puerto.readable.pipeTo(dec.writable).catch(() => {});
    this.lector = dec.readable.getReader();
    let resto = '';
    try {
      for (;;) {
        const { value, done } = await this.lector.read();
        if (done) break;
        resto += value;
        const lineas = resto.split(/\r?\n/);
        resto = lineas.pop();
        lineas.forEach((l) => l.trim() && this.ev.linea(l.trim()));
      }
    } catch { /* cable desconectado */ }
    this.ev.cerrada(false, this.manual ? null : 'Se desconectó el cable USB.');
  }
  enviar(linea) { if (this.enviarBytes) this.enviarBytes(linea + '\n').catch(() => {}); }
  async cerrar() {
    this.manual = true;
    try { await this.lector?.cancel(); } catch {}
    try { await this.tubo; } catch {}
    try { this.escritor?.releaseLock(); } catch {}
    try { await this.puerto?.close(); } catch {}
  }
}

const TRANSPORTES = { sim: ConexionSimulada, ws: ConexionWebSocket, serial: ConexionSerie };

// ---------------------------------------------------------------- una base (estado en vivo)

class Base {
  constructor(cfg) {
    this.cfg = cfg;
    this.estado = 'desconectada';
    this.mensaje = '';
    this.pos = { p: 0, t: 0 };
    this.joy = { x: 0, y: 0 };
    this.joyEnviado = 0;
    this.sondeo = null;
    this.latencia = null;
    this.servosMudos = false;
    this.bateria = null;            // { v, pct } | 'sin-dato' | null (aún no se sabe)
    this.bateriaPedida = 0;
    this.conexion = null;
    this.reintento = null;
    this.espera = 2000;
  }

  signo(eje) { return (eje === 'p' ? this.cfg.invPan : this.cfg.invTilt) ? -1 : 1; }

  conectar(puertoConocido) {
    clearTimeout(this.reintento);
    this.reintento = null;
    if (this.conexion) return;
    if (this.cfg.tipo === 'ws' && !this.cfg.host) {
      this.fijarEstado('desconectada', 'Falta la dirección de la base. Escríbela en Ajustes.');
      return;
    }
    this.fijarEstado('conectando');
    this.conexion = new TRANSPORTES[this.cfg.tipo](this.cfg, {
      abierta: () => {
        this.espera = 2000;
        this.fijarEstado('en-linea');
        this.enviar('V' + VELOCIDADES[this.cfg.vel]);
        this.pedirBateria(true);
      },
      linea: (l) => this.recibir(l),
      cerrada: (inesperada, motivo) => {
        this.conexion = null;
        this.sondeo = null;
        this.latencia = null;
        this.bateria = null;
        if (inesperada && this.cfg.tipo === 'ws') {
          this.reintento = setTimeout(() => this.conectar(), this.espera);
          this.espera = Math.min(10000, this.espera * 1.6);
          this.fijarEstado('error', `No se encuentra la base en ${this.cfg.host}. Revisa que esté encendida y en la misma red Wi-Fi. Reintentando…`);
        } else {
          this.fijarEstado(motivo ? 'error' : 'desconectada', motivo || '');
        }
      },
    });
    this.conexion.abrir(puertoConocido);
  }

  desconectar() {
    clearTimeout(this.reintento);
    this.reintento = null;
    if (this.conexion) this.conexion.cerrar();
    this.conexion = null;
    this.fijarEstado('desconectada');
  }

  fijarEstado(estado, mensaje = '') {
    this.estado = estado;
    this.mensaje = mensaje;
    ui.refrescarEstado();
  }

  enviar(linea, silencioso = false) {
    if (!this.conexion || this.estado !== 'en-linea') return false;
    this.conexion.enviar(linea);
    if (!silencioso) registro.anotar(this, 'tx', linea);
    return true;
  }

  recibir(linea) {
    const pos = linea.match(/^POS P (-?[\d.]+) T (-?[\d.]+)/);
    if (pos) {
      this.pos = { p: this.signo('p') * parseFloat(pos[1]), t: this.signo('t') * parseFloat(pos[2]) };
      if (this.sondeo) {
        const ms = performance.now() - this.sondeo;
        this.latencia = this.latencia == null ? ms : this.latencia * 0.7 + ms * 0.3;
        this.sondeo = null;
      }
      if (this.servosMudos) { this.servosMudos = false; ui.refrescarEstado(); }
      return;
    }
    const bat = linea.match(/^BAT (?:(ERR)|([\d.]+) (\d+))/);
    if (bat) {
      const antes = this.bateria;
      this.bateria = bat[1] ? 'sin-dato' : { v: parseFloat(bat[2]), pct: limitar(parseInt(bat[3], 10), 0, 100) };
      ui.avisarBateria(this, antes);
      ui.refrescarEstado();
      return;
    }
    if (linea.startsWith('ERR lectura')) {
      this.sondeo = null;
      if (!this.servosMudos) { this.servosMudos = true; ui.refrescarEstado(); registro.anotar(this, 'err', linea); }
      return;
    }
    registro.anotar(this, linea.startsWith('ERR') ? 'err' : 'rx', linea);
  }

  sondear() {
    if (this.estado !== 'en-linea') return;
    const ahora = performance.now();
    if (this.sondeo && ahora - this.sondeo < 1000) return;
    this.sondeo = ahora;
    this.enviar('?', true);
  }

  pedirBateria(ya = false) {
    if (this.estado !== 'en-linea') return;
    const ahora = performance.now();
    if (!ya && ahora - this.bateriaPedida < INTERVALO_BATERIA_MS) return;
    this.bateriaPedida = ahora;
    this.enviar('B', true);
  }

  /** Movimiento continuo: x, y de -1 a 1 (y positivo = subir). */
  mando(x, y) {
    const jx = Math.round(limitar(x, -1, 1) * 100) * this.signo('p');
    const jy = Math.round(limitar(y, -1, 1) * 100) * this.signo('t');
    const cambio = jx !== this.joy.x || jy !== this.joy.y;
    const antes = this.joy;
    this.joy = { x: jx, y: jy };
    const ahora = performance.now();
    const detenido = jx === 0 && jy === 0;
    if (detenido) {
      if (antes.x !== 0 || antes.y !== 0) this.enviar('J0 0');
      return;
    }
    if ((cambio && ahora - this.joyEnviado > 50) || ahora - this.joyEnviado > MANDO_REPETIR_MS) {
      this.enviar(`J${jx} ${jy}`, true);
      this.joyEnviado = ahora;
    }
  }

  irA(p, t) {
    const c = this.cfg;
    this.enviar('P' + (this.signo('p') * limitar(p, c.panMin, c.panMax)).toFixed(1));
    this.enviar('T' + (this.signo('t') * limitar(t, c.tiltMin, c.tiltMax)).toFixed(1));
  }

  centrar() { this.enviar('C'); }

  fijarVelocidad(nombre) {
    this.cfg.vel = nombre;
    this.enviar('V' + VELOCIDADES[nombre]);
  }
}

const bases = new Map();
const activa = () => bases.get(almacen.activa);

// ---------------------------------------------------------------- diagnóstico y avisos

const registro = {
  lista: $('#registro'),
  anotar(base, tipo, texto) {
    const li = document.createElement('li');
    li.className = tipo;
    li.textContent = `${hora()}  ${base.cfg.nombre}  ${tipo === 'tx' ? 'enviado' : 'recibido'}  ${texto}`;
    this.lista.appendChild(li);
    while (this.lista.children.length > 200) this.lista.firstChild.remove();
    this.lista.scrollTop = this.lista.scrollHeight;
  },
};

let temporizadorAviso;
function avisar(texto, error = false) {
  const el = $('#aviso');
  el.textContent = texto;
  el.classList.toggle('error', error);
  el.hidden = false;
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(() => { el.hidden = true; }, 3500);
}

// ---------------------------------------------------------------- cruceta

const DIRECCIONES = { arriba: [0, 1], abajo: [0, -1], izquierda: [-1, 0], derecha: [1, 0] };
const TECLAS = { ArrowUp: 'arriba', ArrowDown: 'abajo', ArrowLeft: 'izquierda', ArrowRight: 'derecha' };

/** Mantener apretada una flecha mueve la cámara a la velocidad elegida; al soltarla, se detiene.
 *  Dos flechas a la vez (dos dedos o dos teclas) mueven en diagonal. */
const mando = {
  el: $('#cruceta'),
  punteros: new Map(),    // pointerId -> dirección
  teclas: new Set(),      // direcciones apretadas con el teclado
  control: new Set(),     // direcciones del control de juegos
  valor: { x: 0, y: 0 },

  get activo() { return this.valor.x !== 0 || this.valor.y !== 0; },

  direcciones() {
    return new Set([...this.punteros.values(), ...this.teclas, ...this.control]);
  },

  actualizar() {
    const dirs = this.direcciones();
    let x = 0, y = 0;
    for (const d of dirs) { x += DIRECCIONES[d][0]; y += DIRECCIONES[d][1]; }
    this.el.querySelectorAll('.flecha').forEach((btn) => btn.classList.toggle('activa', dirs.has(btn.dataset.dir)));
    const antes = this.valor;
    this.valor = { x: Math.sign(x), y: Math.sign(y) };
    if (this.valor.x !== antes.x || this.valor.y !== antes.y) activa().mando(this.valor.x, this.valor.y);
  },

  soltar() {
    this.punteros.clear();
    this.teclas.clear();
    this.control.clear();
    this.actualizar();
  },

  /** Control de juegos: su cruceta (botones 12 a 15) o la palanca izquierda, si hay uno conectado. */
  leerControl() {
    if (!navigator.getGamepads) return;
    const gp = [...navigator.getGamepads()].find((g) => g && g.connected);
    const nuevo = new Set();
    if (gp) {
      const boton = (i) => gp.buttons[i] && gp.buttons[i].pressed;
      const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
      if (boton(12) || ay < -0.5) nuevo.add('arriba');
      if (boton(13) || ay > 0.5) nuevo.add('abajo');
      if (boton(14) || ax < -0.5) nuevo.add('izquierda');
      if (boton(15) || ax > 0.5) nuevo.add('derecha');
    }
    const igual = nuevo.size === this.control.size && [...nuevo].every((d) => this.control.has(d));
    if (!igual) { this.control = nuevo; this.actualizar(); }
  },

  iniciar() {
    this.el.querySelectorAll('.flecha').forEach((btn) => {
      const dir = btn.dataset.dir;
      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        try { btn.setPointerCapture(e.pointerId); } catch { /* puntero ya liberado */ }
        btn.focus({ preventScroll: true });
        this.punteros.set(e.pointerId, dir);
        this.actualizar();
      });
      const fin = (e) => { if (this.punteros.delete(e.pointerId)) this.actualizar(); };
      btn.addEventListener('pointerup', fin);
      btn.addEventListener('pointercancel', fin);
      btn.addEventListener('lostpointercapture', fin);
      btn.addEventListener('contextmenu', (e) => e.preventDefault());   // mantener apretado en pantallas táctiles
    });

    this.el.addEventListener('keydown', (e) => {
      const dir = TECLAS[e.key];
      if (!dir) return;
      e.preventDefault();
      if (e.repeat) return;
      this.teclas.add(dir);
      this.actualizar();
    });
    this.el.addEventListener('keyup', (e) => {
      const dir = TECLAS[e.key];
      if (!dir) return;
      this.teclas.delete(dir);
      this.actualizar();
    });
    this.el.addEventListener('focusout', (e) => {
      if (this.el.contains(e.relatedTarget)) return;
      if (this.teclas.size) { this.teclas.clear(); this.actualizar(); }
    });
    // si la ventana pierde el foco con una flecha apretada, la cámara se detiene
    window.addEventListener('blur', () => this.soltar());

    $('#btnCentro').addEventListener('click', () => activa().centrar());

    // mientras se mantiene, se repite la orden para que el firmware no se detenga
    setInterval(() => {
      if (this.activo) activa().mando(this.valor.x, this.valor.y);
    }, MANDO_REPETIR_MS);
  },
};

// ---------------------------------------------------------------- cámara del teléfono (VDO.Ninja)

const camara = {
  urlTelefono: (cfg) => `https://vdo.ninja/?push=${cfg.camaraId}&webcam&audiodevice=0&quality=0&framerate=${FPS_CAMARA}`,
  urlObs: (cfg) => `https://vdo.ninja/?view=${cfg.camaraId}&cleanoutput&noaudio&bitrate=${KBPS_CAMARA}`,
  nombreFuente: (cfg) => `${cfg.nombre} (teléfono)`,

  abrir() {
    const cfg = activa().cfg;
    if (!cfg.camaraId) { cfg.camaraId = idAleatorio(); guardar(); }
    this.dibujar(cfg);
    $('#obsEstado').textContent = '';
    $('#filaClaveObs').hidden = true;
    $('#claveObs').value = almacen.obsClave || '';
    $('#dlgCamara').showModal();
  },

  dibujar(cfg) {
    const url = this.urlTelefono(cfg);
    $('#qr').innerHTML = QR.svg(url, 3);
    $('#enlaceTelefono').textContent = url;
  },

  async agregarAObs() {
    const cfg = activa().cfg;
    const boton = $('#btnAgregarObs');
    const estado = $('#obsEstado');
    if (!$('#filaClaveObs').hidden) { almacen.obsClave = $('#claveObs').value; guardar(); }
    boton.disabled = true;
    estado.textContent = 'Conectando con OBS…';
    try {
      const r = await obs.agregarNavegador(this.nombreFuente(cfg), this.urlObs(cfg), almacen.obsClave);
      estado.textContent = r.creada
        ? `Listo. Se agregó «${r.nombre}» a la escena «${r.escena}».`
        : `Listo. «${r.nombre}» ya estaba en OBS y se actualizó su enlace.`;
      $('#filaClaveObs').hidden = true;
      $('#camaraEstado').textContent = `La imagen de ${cfg.nombre} está en OBS como «${r.nombre}».`;
    } catch (e) {
      $('#filaClaveObs').hidden = false;
      if (e.tipo === 'clave') {
        estado.textContent = almacen.obsClave
          ? 'OBS rechazó la contraseña. Cópiala de nuevo desde OBS y vuelve a tocar Agregar a OBS.'
          : 'OBS pide contraseña. En OBS: Herramientas, Configuración del servidor WebSocket, Mostrar información de conexión. Copia la contraseña aquí y vuelve a tocar Agregar a OBS.';
        $('#claveObs').focus();
      } else if (e.tipo === 'red') {
        estado.textContent = 'No se pudo hablar con OBS. Revisa que OBS esté abierto y que en Herramientas, Configuración del servidor WebSocket, esté marcado Habilitar servidor WebSocket.';
      } else {
        estado.textContent = `OBS no pudo agregar la imagen: ${e.message || e}.`;
      }
    } finally {
      boton.disabled = false;
    }
  },

  async copiar() {
    const url = this.urlObs(activa().cfg);
    try {
      await navigator.clipboard.writeText(url);
      $('#obsEstado').textContent = 'Enlace copiado. En OBS: Fuentes, +, Navegador. Pega el enlace en URL, con ancho 1920 y alto 1080.';
    } catch {
      $('#obsEstado').textContent = `Copia este enlace en una fuente Navegador de OBS (1920 × 1080): ${url}`;
    }
  },

  renovar() {
    const btn = $('#btnNuevoEnlace');
    if (!btn.dataset.confirmar) {
      btn.dataset.confirmar = '1';
      btn.textContent = 'Confirmar: el teléfono tendrá que escanear de nuevo';
      return;
    }
    btn.dataset.confirmar = '';
    btn.textContent = 'Crear un enlace nuevo';
    const cfg = activa().cfg;
    cfg.camaraId = idAleatorio();
    guardar();
    this.dibujar(cfg);
    $('#obsEstado').textContent = 'Enlace nuevo creado. Escanéalo con el teléfono y toca Agregar a OBS para actualizar la imagen.';
  },
};

// ---------------------------------------------------------------- OBS (obs-websocket 5)

const obs = {
  async sha256(texto) {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
    return btoa(String.fromCharCode(...new Uint8Array(h)));
  },

  sesion(clave) {
    return new Promise((resolver, rechazar) => {
      let ws;
      try { ws = new WebSocket(`ws://127.0.0.1:${PUERTO_OBS}`); } catch { rechazar({ tipo: 'red' }); return; }
      const pendientes = new Map();
      let lista = false, n = 0;
      const plazo = setTimeout(() => { if (!lista) { ws.close(); rechazar({ tipo: 'red' }); } }, 4000);
      const pedir = (tipo, datos = {}) => new Promise((res, rej) => {
        const id = 'r' + (++n);
        pendientes.set(id, { res, rej });
        ws.send(JSON.stringify({ op: 6, d: { requestType: tipo, requestId: id, requestData: datos } }));
      });
      ws.onclose = (ev) => {
        clearTimeout(plazo);
        if (!lista) rechazar({ tipo: ev.code === 4009 ? 'clave' : 'red' });
        pendientes.forEach((p) => p.rej(new Error('OBS cerró la conexión')));
      };
      ws.onmessage = async (m) => {
        const msg = JSON.parse(m.data);
        if (msg.op === 0) {
          const ident = { rpcVersion: 1 };
          const auth = msg.d.authentication;
          if (auth) {
            if (!clave) { lista = false; clearTimeout(plazo); rechazar({ tipo: 'clave' }); ws.close(); return; }
            if (!crypto.subtle) { rechazar({ tipo: 'otro', message: 'abre el panel desde http://localhost para usar la contraseña' }); ws.close(); return; }
            const secreto = await this.sha256(clave + auth.salt);
            ident.authentication = await this.sha256(secreto + auth.challenge);
          }
          ws.send(JSON.stringify({ op: 1, d: ident }));
        } else if (msg.op === 2) {
          lista = true;
          clearTimeout(plazo);
          resolver({ pedir, cerrar: () => ws.close() });
        } else if (msg.op === 7) {
          const p = pendientes.get(msg.d.requestId);
          if (p) { pendientes.delete(msg.d.requestId); p.res(msg.d); }
        }
      };
    });
  },

  async agregarNavegador(nombre, url, clave) {
    // la fuente Navegador de OBS renderiza a 30 FPS salvo que se le pida otra cosa
    const ajustes = { url, width: 1920, height: 1080, fps_custom: true, fps: FPS_CAMARA };
    const s = await this.sesion(clave);
    try {
      const ok = (r) => {
        if (!r.requestStatus.result) throw Object.assign(new Error(r.requestStatus.comment || `código ${r.requestStatus.code}`), { codigo: r.requestStatus.code });
        return r.responseData || {};
      };
      const esc = ok(await s.pedir('GetCurrentProgramScene'));
      const escena = esc.sceneName || esc.currentProgramSceneName;
      const r = await s.pedir('CreateInput', {
        sceneName: escena,
        inputName: nombre,
        inputKind: 'browser_source',
        inputSettings: ajustes,
        sceneItemEnabled: true,
      });
      if (!r.requestStatus.result && r.requestStatus.code === 601) {      // ya existe: se actualiza
        ok(await s.pedir('SetInputSettings', { inputName: nombre, inputSettings: ajustes }));
        return { creada: false, nombre, escena };
      }
      const creado = ok(r);
      const video = ok(await s.pedir('GetVideoSettings'));
      await s.pedir('SetSceneItemTransform', {
        sceneName: escena,
        sceneItemId: creado.sceneItemId,
        sceneItemTransform: {
          boundsType: 'OBS_BOUNDS_SCALE_INNER',
          boundsWidth: video.baseWidth,
          boundsHeight: video.baseHeight,
          boundsAlignment: 0,
          alignment: 5,
          positionX: 0,
          positionY: 0,
        },
      });
      return { creada: true, nombre, escena };
    } finally {
      s.cerrar();
    }
  },
};

// ---------------------------------------------------------------- interfaz

const ui = {
  editandoPresets: false,

  textoEstado(b) {
    const c = b.cfg;
    if (b.estado === 'en-linea') {
      const donde = c.tipo === 'sim' ? 'Simulación: no hay una base real conectada'
        : c.tipo === 'serial' ? 'Conectada por cable USB'
        : `Conectada por Wi-Fi (${c.host})`;
      return b.servosMudos ? `${donde}, pero los motores no responden. Revisa la batería y el interruptor.` : donde;
    }
    if (b.estado === 'conectando') return c.tipo === 'ws' ? `Buscando la base en ${c.host}…` : 'Conectando…';
    return b.mensaje || (c.tipo === 'serial' ? 'Desconectada. Toca Conectar y elige el puerto USB.' : 'Desconectada');
  },

  estadoVisible: (b) => (b.estado === 'en-linea' && b.servosMudos ? 'error' : b.estado),

  nivelBateria(b) {
    if (!b || b.estado !== 'en-linea' || b.bateria == null) return null;
    if (b.bateria === 'sin-dato') return 'sin-dato';
    return b.bateria.pct <= BATERIA_CRITICA ? 'critica' : b.bateria.pct <= BATERIA_BAJA ? 'baja' : 'normal';
  },

  dibujarBateria(b) {
    const el = $('#bateria');
    const nivel = this.nivelBateria(b);
    el.hidden = nivel == null;
    if (nivel == null) return;
    el.dataset.nivel = nivel;
    if (nivel === 'sin-dato') {
      $('#batTexto').textContent = '—';
      el.title = 'No se pudo leer la batería: los motores no responden.';
    } else {
      const { v, pct } = b.bateria;
      $('#batNivel').setAttribute('width', (18 * pct / 100).toFixed(1));
      $('#batTexto').textContent = `${pct} %`;
      el.title = `Batería de ${b.cfg.nombre}: ${pct} % (${v.toFixed(1).replace('.', ',')} V)`;
    }
    el.setAttribute('aria-label', el.title);
  },

  /** Avisa una sola vez al cruzar el 20 % y el 10 %. */
  avisarBateria(b, antes) {
    if (!b.bateria || b.bateria === 'sin-dato') return;
    const pct = b.bateria.pct;
    const previo = antes && antes !== 'sin-dato' ? antes.pct : 100;
    if (pct <= BATERIA_CRITICA && previo > BATERIA_CRITICA) {
      avisar(`${b.cfg.nombre}: batería al ${pct} %. Cárgala o cámbiala ahora; la base se apagará pronto.`, true);
    } else if (pct <= BATERIA_BAJA && previo > BATERIA_BAJA) {
      avisar(`${b.cfg.nombre}: batería al ${pct} %. Cárgala al terminar la transmisión.`);
    }
  },

  refrescarEstado() {
    const b = activa();
    if (!b) return;
    this.dibujarBateria(b);
    $('#tally').dataset.estado = this.estadoVisible(b);
    $('#estadoTexto').textContent = this.textoEstado(b);
    const btn = $('#btnConectar');
    const serie = b.cfg.tipo === 'serial';
    btn.hidden = !(serie || b.estado === 'desconectada' || b.estado === 'error');
    btn.textContent = b.conexion || b.reintento ? 'Desconectar' : 'Conectar';
    if (!serie && b.reintento) btn.hidden = true;
    this.dibujarBases();
  },

  dibujarBases() {
    const lista = $('#basesLista');
    lista.replaceChildren();
    for (const cfg of almacen.bases) {
      const b = bases.get(cfg.id);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'base-chip';
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', String(cfg.id === almacen.activa));
      const tally = document.createElement('span');
      tally.className = 'tally';
      tally.dataset.estado = this.estadoVisible(b);
      chip.append(tally, cfg.nombre);
      chip.title = this.textoEstado(b);
      const nivel = this.nivelBateria(b);
      if (nivel === 'baja' || nivel === 'critica') {
        const bat = document.createElement('span');
        bat.className = 'bat-chip';
        bat.dataset.nivel = nivel;
        bat.textContent = `${b.bateria.pct} %`;
        chip.append(bat);
        chip.title += `. Batería al ${b.bateria.pct} %`;
      }
      chip.addEventListener('click', () => this.seleccionar(cfg.id));
      lista.appendChild(chip);
    }
  },

  seleccionar(id) {
    mando.soltar();                        // nunca dejar una base moviéndose al cambiar
    almacen.activa = id;
    guardar();
    const b = activa();
    document.querySelector(`input[name="vel"][value="${b.cfg.vel}"]`).checked = true;
    this.editandoPresets = false;
    this.dibujarPresets();
    this.refrescarEstado();
    $('#camaraEstado').textContent = 'Conecta la cámara del teléfono para verla en OBS.';
  },

  dibujarPresets() {
    const cont = $('#presets');
    const b = activa();
    cont.replaceChildren();
    cont.classList.toggle('editando', this.editandoPresets);
    const btnEditar = $('#btnEditarPresets');
    btnEditar.setAttribute('aria-pressed', String(this.editandoPresets));
    btnEditar.textContent = this.editandoPresets ? 'Listo' : 'Editar';
    btnEditar.hidden = b.cfg.presets.length === 0;

    if (!b.cfg.presets.length) {
      const vacio = document.createElement('p');
      vacio.className = 'presets-vacio';
      vacio.textContent = 'Mueve la cámara a un lugar que uses seguido (púlpito, coro) y toca Guardar esta posición.';
      cont.appendChild(vacio);
    }

    b.cfg.presets.forEach((pr, i) => {
      const celda = document.createElement('div');
      celda.className = 'preset-celda';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset';
      btn.textContent = pr.nombre;
      btn.title = `Ir a ${pr.nombre} (pan ${fmtGrados(pr.p)}, tilt ${fmtGrados(pr.t)})`;
      btn.addEventListener('click', () => b.irA(pr.p, pr.t));
      celda.appendChild(btn);
      if (this.editandoPresets) {
        const borrar = document.createElement('button');
        borrar.type = 'button';
        borrar.className = 'enlace peligro preset-borrar';
        borrar.textContent = 'Borrar';
        borrar.setAttribute('aria-label', `Borrar ${pr.nombre}`);
        borrar.addEventListener('click', () => {
          b.cfg.presets.splice(i, 1);
          guardar();
          if (!b.cfg.presets.length) this.editandoPresets = false;
          this.dibujarPresets();
        });
        celda.appendChild(borrar);
      }
      cont.appendChild(celda);
    });
    $('#btnGuardarPreset').disabled = b.cfg.presets.length >= MAX_PRESETS;
  },

  pedirNombrePreset() {
    const b = activa();
    const dlg = $('#dlgPreset');
    const f = $('#formPreset');
    f.elements.nombre.value = '';
    const pos = { ...b.pos };     // la posición del momento en que se tocó Guardar
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return;
      const nombre = f.elements.nombre.value.trim() || `Posición ${b.cfg.presets.length + 1}`;
      b.cfg.presets.push({ nombre, p: Math.round(pos.p * 10) / 10, t: Math.round(pos.t * 10) / 10 });
      guardar();
      this.dibujarPresets();
      avisar(`Se guardó «${nombre}».`);
    };
    dlg.showModal();
  },

  abrirAjustes(cfg, nueva = false) {
    const dlg = $('#dlgBase');
    const f = $('#formBase');
    $('#dlgTitulo').textContent = nueva ? 'Agregar otra cámara' : `Ajustes de ${cfg.nombre}`;
    for (const k of ['nombre', 'tipo', 'host', 'puerto', 'panMin', 'panMax', 'tiltMin', 'tiltMax']) f.elements[k].value = cfg[k];
    f.elements.invPan.checked = cfg.invPan;
    f.elements.invTilt.checked = cfg.invTilt;
    f.dataset.tipo = cfg.tipo;
    const quitar = $('#btnEliminarBase');
    quitar.hidden = nueva || almacen.bases.length < 2;
    quitar.textContent = 'Quitar cámara';
    quitar.dataset.confirmar = '';
    $('#avisoSerial').textContent = ConexionSerie.disponible()
      ? 'Para pruebas con la base conectada al computador. Cierra antes el monitor serie de Arduino.'
      : 'OBS no permite el cable USB. Para probar por cable, abre el panel en Chrome o Edge.';

    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return;
      const e = f.elements;
      const antes = { tipo: cfg.tipo, host: cfg.host, puerto: cfg.puerto };
      cfg.nombre = e.nombre.value.trim() || cfg.nombre;
      cfg.tipo = e.tipo.value;
      cfg.host = e.host.value.trim();
      cfg.puerto = Number(e.puerto.value) || 81;
      cfg.panMin = Number(e.panMin.value); cfg.panMax = Number(e.panMax.value);
      cfg.tiltMin = Number(e.tiltMin.value); cfg.tiltMax = Number(e.tiltMax.value);
      if (!(cfg.panMin < cfg.panMax)) [cfg.panMin, cfg.panMax] = [LIMITES_FIRMWARE.panMin, LIMITES_FIRMWARE.panMax];
      if (!(cfg.tiltMin < cfg.tiltMax)) [cfg.tiltMin, cfg.tiltMax] = [LIMITES_FIRMWARE.tiltMin, LIMITES_FIRMWARE.tiltMax];
      cfg.invPan = e.invPan.checked;
      cfg.invTilt = e.invTilt.checked;
      if (nueva) { almacen.bases.push(cfg); bases.set(cfg.id, new Base(cfg)); }
      guardar();
      const b = bases.get(cfg.id);
      if (nueva || antes.tipo !== cfg.tipo || antes.host !== cfg.host || antes.puerto !== cfg.puerto) {
        b.desconectar();
        if (cfg.tipo !== 'serial') b.conectar();
      }
      this.seleccionar(cfg.id);
    };
    dlg.showModal();
  },
};

// ---------------------------------------------------------------- arranque

function iniciar() {
  for (const cfg of almacen.bases) bases.set(cfg.id, new Base(cfg));
  if (!bases.has(almacen.activa)) almacen.activa = almacen.bases[0].id;

  mando.iniciar();
  ui.seleccionar(almacen.activa);

  for (const b of bases.values()) if (b.cfg.tipo !== 'serial') b.conectar();
  if (ConexionSerie.disponible()) {
    navigator.serial.getPorts().then((puertos) => {
      const b = [...bases.values()].find((x) => x.cfg.tipo === 'serial');
      if (b && puertos.length) b.conectar(puertos[0]);
    });
  }

  $('#btnConectar').addEventListener('click', () => {
    const b = activa();
    if (b.conexion || b.reintento) b.desconectar(); else b.conectar();
  });
  $('#btnEditarBase').addEventListener('click', () => ui.abrirAjustes(activa().cfg));
  $('#btnAgregarBase').addEventListener('click', () => ui.abrirAjustes(camaraNueva(almacen.bases.length + 1), true));
  $('#formBase').elements.tipo.addEventListener('change', (e) => { $('#formBase').dataset.tipo = e.target.value; });
  $('#btnEliminarBase').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (!btn.dataset.confirmar) { btn.dataset.confirmar = '1'; btn.textContent = 'Confirmar: quitar esta cámara'; return; }
    const b = activa();
    b.desconectar();
    bases.delete(b.cfg.id);
    almacen.bases = almacen.bases.filter((c) => c.id !== b.cfg.id);
    $('#dlgBase').close('quitada');
    ui.seleccionar(almacen.bases[0].id);
    avisar(`Se quitó ${b.cfg.nombre}.`);
  });

  document.querySelectorAll('input[name="vel"]').forEach((r) => r.addEventListener('change', () => {
    activa().fijarVelocidad(r.value);
    guardar();
  }));

  $('#btnGuardarPreset').addEventListener('click', () => ui.pedirNombrePreset());
  $('#btnEditarPresets').addEventListener('click', () => { ui.editandoPresets = !ui.editandoPresets; ui.dibujarPresets(); });

  $('#btnCamara').addEventListener('click', () => camara.abrir());
  $('#btnAgregarObs').addEventListener('click', () => camara.agregarAObs());
  $('#btnCopiarObs').addEventListener('click', () => camara.copiar());
  $('#btnNuevoEnlace').addEventListener('click', () => camara.renovar());

  setInterval(() => { for (const b of bases.values()) { b.sondear(); b.pedirBateria(); } }, INTERVALO_SONDEO_MS);

  const lectura = $('#lectura'), latencia = $('#latencia');
  let ultimo = '';
  (function cuadro() {
    mando.leerControl();
    const b = activa();
    const txt = `Pan ${fmtGrados(b.pos.p)} y tilt ${fmtGrados(b.pos.t)}`;
    if (txt !== ultimo) { lectura.textContent = txt; ultimo = txt; }
    latencia.textContent = b.latencia != null && b.estado === 'en-linea'
      ? `Tiempo de respuesta de la base: ${Math.round(b.latencia)} ms (ida y vuelta).` : '';
    requestAnimationFrame(cuadro);
  })();
}

iniciar();
