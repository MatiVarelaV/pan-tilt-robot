# Base robotizada Pan/Tilt para cámaras

Sistema de soporte robótico motorizado **Pan/Tilt** para teléfonos/cámaras, con control
remoto centralizado desde una interfaz web integrable en **OBS Studio** como *Custom Browser
Dock*. Pensado para operar varias bases de forma independiente sobre la red local, con
movimiento fluido y silencioso apto para grabación de audio y video.

Proyecto de la asignatura **Proyecto Electrónico** — Ingeniería Civil Electrónica,
Universidad de Concepción.

## Características

- **Movimiento Pan/Tilt** con control de velocidad progresivo (≈13, 35 y 79 °/s).
- **Firmware ESP32**: control de servos inteligentes **Feetech ST3215**, servidor WebSocket
  propio, Wi-Fi en modo estación o punto de acceso, lectura de batería (pack 3S) y protocolo
  de comandos por texto.
- **Interfaz web** sin dependencias (HTML + CSS + JS): cruceta de control, posiciones
  guardadas, *tally* por cámara, estado de batería y QR para enviar el video del teléfono.
- **Integración con OBS** vía WebSocket (agrega la fuente de cámara a la escena) y
  **VDO.Ninja** para la imagen del teléfono.
- **Diseño mecánico** propio (piezas para impresión 3D) y electrónico (alimentación).

## Especificaciones del prototipo

| Parámetro | Valor |
|---|---|
| Paneo (Pan) | ≥ 180° |
| Elevación (Tilt) | ± 45° |
| Carga útil | ≥ 500 g |
| Actuadores | Servos Feetech ST3215 (bus serie) |
| Controlador | ESP32 |
| Comunicación | Wi-Fi / WebSocket sobre red local (LAN) |

## Estructura del repositorio

```
firmware/        Firmware ESP32 (Arduino): control de servos, Wi-Fi y WebSocket
interfaz-web/    Panel de control web (Custom Browser Dock de OBS)
modelos/         Modelos mecánicos: STL para impresión 3D y STEP/DXF del servo
diagramas/       Arquitectura del sistema y esquemático de alimentación
docs/            Documento de requerimientos e informe del proyecto
```

## Puesta en marcha

### Firmware
1. Abrir `firmware/firmware_pantilt.ino` en el IDE de Arduino (core ESP32).
2. Configurar la red Wi-Fi reemplazando los valores de ejemplo:
   ```cpp
   const char *WIFI_RED   = "NOMBRE_DE_LA_RED";
   const char *WIFI_CLAVE = "CLAVE_DE_LA_RED";
   ```
   (También puede configurarse por USB con el comando `RED <nombre>;<clave>`.)
3. Compilar y cargar. La base queda accesible en `pantilt-1.local`, puerto `81`.

### Interfaz web
```powershell
python -m http.server 8080 --bind 127.0.0.1 --directory interfaz-web
```
En OBS: *Docks → Custom Browser Docks…*, URL `http://localhost:8080`.

Más detalle del panel y del protocolo en [`interfaz-web/README.md`](interfaz-web/README.md).

## Autor

**Matías Varela Villena** — Ingeniería Civil Electrónica, Universidad de Concepción.
