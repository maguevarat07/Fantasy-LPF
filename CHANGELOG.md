# Cambios de Fantasy LPF

## v2026-12-11-despliegue

- Separa el limitador persistente de autenticación y la conexión administrativa. Corrige el filtro de usuarios inactivos.
- Corrige el arrastre del XI, los fichajes concurrentes, las bajas en la plantilla y el recálculo de puntos con comodines o partidos reasignados.
- Acota el catálogo al torneo y actualiza la jornada y el cierre con la aplicación abierta.
- Archiva mensajes inválidos de la cola. Corrige los fixtures de la cuenta demo y del examen final.
- Aplica la migración `202612110001_auth_rate_limits.sql` antes de desplegar esta versión de la API.
- Validación con Node.js 22. Permanecen cuatro entradas de severidad moderada en la cadena de Cheerio.
