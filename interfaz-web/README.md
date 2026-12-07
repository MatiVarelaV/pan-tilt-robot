# Panel de cámaras robotizadas

Panel web (HTML + CSS + JS, sin dependencias) para mover las bases Pan/Tilt y llevar la imagen
del teléfono a OBS. Está pensado para el equipo de multimedia de una transmisión: se usa como
*Custom Browser Dock* dentro de OBS Studio.

## Qué tiene

- **Cruceta de 4 flechas:** es la única forma de mover la cámara. Mientras mantienes apretada una flecha, la cámara se mueve a la velocidad elegida; al soltarla, se detiene. Dos flechas a la vez mueven en diagonal. El botón del medio, **Centro**, vuelve a la posición de inicio. Con el foco en la cruceta también sirven las flechas del teclado, y si hay un control de juegos conectado, su cruceta o su palanca izquierda (no probado dentro de OBS).
- **Batería:** junto al estado se ve el porcentaje de la batería de la base. Se pone ámbar al 20 % y rojo al 10 %, con un aviso cada vez. Si la cámara no es la que estás mirando, el porcentaje aparece en su pestaña cuando está bajo.
- **Velocidad:** Lenta, Normal y Rápida (≈ 13, 35 y 79 °/s como máximo).
- **Posiciones guardadas:** se guardan con un nombre ("Púlpito", "Coro") y se recuperan con un toque.
- **Imagen del teléfono:** muestra un QR para el teléfono y agrega la imagen a la escena de OBS con un botón.
- **Varias cámaras:** cada base tiene su pestaña con un tally (verde = conectada, rojo = sin respuesta).

## Conexiones

| Conexión | Para qué |
|---|---|
| Wi-Fi | Uso normal. Dirección `pantilt-1.local` (o la IP que muestra el monitor serie), puerto 81. |
| Simulación | Demostrar el panel sin una base real. |
| Cable USB | Pruebas en el banco. Solo en Chrome o Edge, no en OBS. |

## Protocolo (firmware `firmware_pantilt.ino`)

| Orden | Respuesta |
|---|---|
| `J<x> <y>` (−100 a 100) | ninguna. Movimiento continuo mientras se mantiene una flecha: se repite cada 100 ms; la base se detiene si pasan 400 ms sin recibirla |
| `P<grados>` / `T<grados>` | `OK P <g>` / `OK T <g>` |
| `C` | `OK P 0.0` y `OK T 0.0` |
| `V<pasos/s>` | `OK V <v>` |
| `?` | `POS P <g> T <g>`, o `ERR lectura` |
| `B` | `BAT <voltios> <porcentaje>`, o `BAT ERR` si los servos no responden. El voltaje se lee de los servos, que van directo al pack 3S |
| `W` | `WIFI <estado> <ip>` |
| `RED <nombre>;<clave>` (solo por USB) | guarda la red Wi-Fi en el ESP32 y reinicia. `RED` la muestra, `RED -` la olvida |

## Imagen del teléfono

Se usa **VDO.Ninja**: gratis, funciona en el navegador del teléfono y no hay que instalar ninguna aplicación.
Cada cámara tiene un enlace propio con un código aleatorio.

1. En el teléfono, escanea el QR → toca **Start** → elige la cámara trasera.
2. En el panel, toca **Agregar a OBS**. Se crea una fuente Navegador de 1920 × 1080 en la escena actual, ajustada al lienzo y sin audio (el audio va por la mesa de sonido).

"Agregar a OBS" usa el servidor WebSocket de OBS. Hay que activarlo una vez en *Herramientas → Configuración del servidor WebSocket → Habilitar servidor WebSocket*. Después se copia la contraseña con *Mostrar información de conexión*. Si no se quiere activarlo, "Copiar el enlace para agregarlo a mano" da la URL para crear la fuente Navegador a mano.

VDO.Ninja necesita internet para establecer la conexión. El video viaja directo por la red local cuando se puede.

## Abrirlo

```powershell
python -m http.server 8080 --bind 127.0.0.1 --directory interfaz-web
```

En OBS: *Docks → Custom Browser Docks…*, nombre `Cámaras`, URL `http://localhost:8080`.
