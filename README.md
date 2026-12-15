# Mantenimiento QR — v0.16

App web (línea C, clase 3: GitHub + Cloudflare Workers + D1) para la hoja de vida de equipos de refrigeración de C.I. Maxiflores.
Funciona SIN INTERNET: lo que se anota sin señal queda en el celular y se envía solo cuando vuelve la conexión.

## Qué incluye
- Lista de 58 equipos con buscador (por número o cuarto) y filtros: fuera de servicio (29 y 32), pendiente R422D, posible fuga.
- Ficha por equipo: foto, cuartos (12, 13 y 45 aparecen en dos cuartos), gas, evaporadores con motores, novedad.
- Hoja de vida: preventivo/correctivo, descripción, ejecutó / recibió / supervisó, fotos del trabajo y foto del soporte del técnico.
- Control de gas: libras por recarga, total de 12 meses y alerta (2 recargas en 12 meses = "revisar fuga"; 3 o más = "posible fuga").
- Hoja para imprimir los 58 QR (menú inferior "Imprimir QR"). El QR abre `https://TU-SITIO/#/e/9`.
- Datos cargados del INFORME FREON con las correcciones acordadas (15-A/15-B, 36-A/36-B, 27-A, 45-B, 46-A/B/C, gas del 14 = R407) y el registro real del equipo 9 (13-07-2026, 10 lb de R407C).

## Publicación (una sola vez)
1. Cloudflare -> Storage & Databases -> D1 -> crear base llamada `mantenimiento`. Copia su ID.
2. En `wrangler.jsonc` reemplaza `PEGAR_AQUI_EL_ID_DE_LA_BASE_D1` por ese ID.
3. En la consola de esa base D1: pega y ejecuta `db/schema.sql`, y después `db/seed.sql` (cada uno completo).
4. Sube TODO este proyecto a un repositorio PRIVADO de GitHub (un solo commit) y conéctalo en Cloudflare -> Workers & Pages -> Create -> Import a repository. Nunca borres `wrangler.jsonc`.
5. En el Worker -> Settings -> Variables and secrets, crea como **Secret**: `ADMIN_PASSWORD` (la clave de entrada, larga) y `SESSION_SECRET` (cualquier texto largo y aleatorio, 40+ caracteres).
6. Abre el sitio, entra con la clave, ve a "Imprimir QR" y revisa que el nombre coincida con las etiquetas de acetato.

## Puesta en marcha en la planta
- Cada celular (encargado y técnico) debe abrir el sitio UNA vez con buena señal, entrar con la clave y esperar a que cargue la lista. Después abre sin señal.
- En Android: menú de Chrome -> "Instalar app" / "Agregar a pantalla de inicio".
- Si el QR se escanea con la cámara del celular, abre el navegador con la misma app (también funciona sin señal si ya se cargó antes).
- Para ver fotos sin señal, deben haberse visto/cargado antes con conexión.
- Estado arriba a la derecha: "Sin conexión · N por enviar". Toca ahí para ver y reenviar pendientes.

## Para revisar con el técnico / la empresa
- Umbral de fuga (`CFG` en `public/app.js`): 2 y 3 recargas por año son supuestos míos. Ajustar con el técnico.
- Códigos de evaporador normalizados con guion (`12A` -> `12-A`, `26A/B/C` -> `26-A/B/C`). El 47 quedó como `47`. Confirmar contra las etiquetas.
- El cuarto "NO FRIO BQR" quedó sin equipos. Equipo 45: 45-A en Tapado 2 y 45-B en Despachos 1.
- Una sola clave para todos (encargado y técnico). Roles y usuarios por empresa quedan para otra versión.
- Las fotos se guardan dentro de D1 comprimidas (~100-200 KB cada una). Si crecen mucho, pasar a Cloudflare R2.

## NO incluido todavía
Botones de supervisores (QR sin usuario), informe mensual, panel multi-cliente, importación de Excel desde la app, sensores, registro/seguimiento del aviso de falla, frecuencia de preventivo por equipo.

## Lo que NO se pudo probar
Celulares reales con señal mala, Cloudflare real (D1, despliegue, cookies Secure), instalación como app en Android, cámara real. Se probó con una base simulada y un navegador de pruebas: login, API, validaciones, registro con gas y fotos sin conexión y envío automático al volver la señal, QR legible.

## Archivos
`wrangler.jsonc` · `src/worker.js` (API) · `db/schema.sql` y `db/seed.sql` · `public/` (index.html, app.js, styles.css, sw.js, qr.js, manifest e íconos)

## Versión
v0.1 (2026-12-12): primera entrega. Cambios posteriores abajo (v0.5 a v0.8).

## v0.5
- Respaldo (.json con fotos y .csv) en el pie, solo técnico.
- Borrado recuperable (pantalla "Borrados").
- Segunda clave de solo ver: Secret `VIEW_PASSWORD` (distinta de la del técnico).
- Cambiar una clave cierra las sesiones de esa clave. Salir requiere señal y borra las fotos guardadas en el celular.
- `public/_headers` con protecciones; CSP en modo solo reporte.
- Antes de subir, en la consola de D1 (una sola vez): `ALTER TABLE registros ADD COLUMN borrado TEXT;`

## v0.6
- "Preventivos en lote" (lista de equipos y cronograma), solo técnico.
- "Imprimir este QR" en la ficha del equipo.
- Estado arriba: "Enviando…" y "Enviado ✓".
- Los formularios ya no se borran cuando vuelve la señal o se reintenta el envío.
- Sin cambios en D1 ni en `src/worker.js`.

## v0.7
- Agregar y editar equipos y evaporadores (y crear cuartos), y retirar/recuperar equipos. Solo técnico y con señal.
- Antes de subir, en la consola de D1 (una sola vez): `ALTER TABLE equipos ADD COLUMN retirado TEXT;`

## v0.8
- Los QR y el mensaje de falla usan siempre la URL oficial (`CFG.baseUrl` en `public/app.js`), sin importar desde qué dirección se abra la app.
- Login: 5 intentos fallidos en 15 minutos bloquean 15 minutos. `SESSION_SECRET` debe tener 16 caracteres o más. Si `VIEW_PASSWORD` es igual a `ADMIN_PASSWORD`, se ignora.
- `robots.txt` y `noindex`: la app no sale en buscadores.
- `wrangler.jsonc`: `name` ahora es `cuartos-frios` (igual al Worker en Cloudflare).
- `db/seed.sql` sin líneas de comentario (para pegar en la consola de D1 desde el celular).
- Sin cambios en D1.
- OJO: cambiar `CFG.whatsapp` en `public/app.js` por el número real del técnico (hoy es el de pruebas).

## Respaldo y restauración
El panel NO tiene botón de restaurar. Si un cambio daña la base, D1 -> Time Travel (plan Free: 7 días). Restaurar desde el .json es trabajo manual. Guardar el respaldo mensual fuera del celular y comprobar que abre.

## v0.9 (diseño)
- Encabezado con degradado azul hielo y copo de nieve en SVG (ya no emoji). `theme-color` más oscuro.
- Panel de 4 contadores arriba de la lista: equipos activos, preventivos vencidos, posibles fugas, por enviar. "Vencidos" y "fugas" son botones que activan el filtro.
- Franja de color a la izquierda de cada tarjeta: rojo (fuera de servicio, posible fuga o preventivo vencido), ámbar (revisar fuga o preventivo próximo), cian (pendiente R422D), verde (todo bien).
- Barra de 3 segmentos con las recargas de gas del año en la ficha del equipo.
- Animaciones cortas (entrada de tarjetas, "Enviado ✓"); se desactivan si el celular pide menos movimiento.
- Sin cambios en D1 ni en `src/worker.js`. Cambia `sw.js` (v0.9.0), así que el celular se actualiza al abrir con señal.

## v0.10 (diseño panel de refrigeración)
- Íconos propios en SVG (copo, ventilador/evaporador, gas, llave, alerta, cuarto, calendario, QR). Ya no se usan emojis.
- Login con tarjeta de bienvenida (copo girando lento).
- Lista: cada equipo con ícono de ventilador, franja y color según estado.
- Ficha: panel de control con número grande, luz de estado (LED) y 3 datos (gas, evaporadores, próximo preventivo). El ventilador gira si el equipo está en servicio.
- Hoja de vida: franja cian para preventivos y ámbar para correctivos, con ícono.
- Cronograma con franjas de color (vencido, próximo, sin registro).
- Barra de navegación inferior (Equipos, Cronograma, QR), que se oculta al imprimir y en el login.
- Animaciones se desactivan con "reducir movimiento". Sin cambios en D1 ni en `src/worker.js`. `sw.js` pasa a v0.10.0.

## v0.11 (diseño Escarcha índigo)
- Paleta azul violeta y hielo (encabezado, panel del equipo, botones, barra inferior) con versión oscura automática.
- Tipografía: tamaños y pesos más legibles (títulos, etiquetas de formularios, insignias y chips), números alineados. Sin fuentes externas (la CSP no cambia).
- Insignias con fondo de color (rojo, ámbar, verde, violeta); fechas de preventivo en dos recuadros (Último / Próximo); etiqueta "Próximo preventivo".
- Pie de página sin puntos sueltos. `sw.js` pasa a v0.11.0. Sin cambios en D1 ni en `src/worker.js`.

## v0.12.0
- Las tarjetas de arriba son los filtros (se quitaron las etiquetas repetidas). Encabezado y tarjetas de equipo nuevos.
- Un solo botón "Mantenimiento" (el gas se marca con "Se recargó gas").
- "Posible fuga" pasa a "N recargas en 12 meses · por revisar". El técnico guarda el resultado (Por revisar, Fuga confirmada, Fuga reparada, No es fuga) y una nota; la clave de solo ver lo consulta. Se guarda la última revisión; una recarga nueva la vuelve a "Por revisar".
- Antes de subir, en la consola de D1: ejecutar `db/v0.12.sql` (se puede repetir sin dañar nada).

## v0.13.0
- "Pendiente R422D" pasa a "Cambio de gas": en cada equipo se elige el refrigerante nuevo (R407C, R422D, R507, Otro o Por definir) y la tarjeta permite filtrar por cada uno.
- Se quitó la tarjeta "Gas por atender" (el aviso de recargas sigue en cada equipo).
- Antes de subir, en la consola de D1 (una sola vez): `db/v0.13.sql`. Los equipos ya marcados quedan "Por definir".

## v0.14.0
- Menú inferior: indicador en píldora y pestaña "Pendientes" (solo técnico) con el número de envíos sin subir; en rojo si alguno tiene error.
- No requiere cambios en D1.

## v0.16.0
- Vista previa al compartir el enlace por WhatsApp: etiquetas `og:` en `index.html` (nombre, descripción y el ícono de 512 px, que pesa unos 5 KB; WhatsApp pide menos de 600 KB). La app sigue con `noindex`. Si cambia la URL oficial, editar `og:url` y `og:image` (y `CFG.baseUrl`).
- Registro de errores: el servidor anota los fallos 500 y los celulares avisan de errores de la app y de envíos rechazados (máx. 5 por apertura, solo con señal). Pantalla "Errores" en el pie (solo técnico): últimos 100, se conservan 30 días y 300 filas. No se guarda ninguna clave, foto ni texto de los registros.
- Antes de subir, en la consola de D1 (una sola vez): `db/v0.16.sql`. Si no se ejecuta, la app sigue funcionando; solo no se anotan errores.
- `sw.js` pasa a v0.16.0.
