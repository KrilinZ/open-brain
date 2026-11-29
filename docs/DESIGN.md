# Sistema de diseño de Open Brain

> Este documento existe por una razón concreta: que la **superficie** de la app cuente la misma
> historia de intención que el código. Una UI puede estar bien construida y aun así *parecer*
> generada — y eso la infravende. Aquí se decide, con criterio explícito, cómo se ve y por qué.

## 0. El problema: la "estética IA por defecto"

Hay un look que delata a las apps hechas a golpe de prompt. No es feo por sí mismo; es **genérico
y sin decisiones**. Sus *tells*:

- **Gradiente neón** (rosa→violeta) como identidad, en vez de un color con significado.
- **Glassmorphism** por todas partes (`backdrop-blur` + bordes translúcidos) sin jerarquía.
- **Glow / drop-shadow de colores** en todo lo que se mueve.
- **Todo animado a la vez**: pulsos, shimmer, float — el ojo no sabe dónde mirar.
- **Badges tipo "LIVE"** y microtipografía en mayúsculas con `tracking` enorme.
- Escalas de tamaño/espaciado **ad hoc** (números mágicos: `text-[8px]`, `py-0.5`, gaps sueltos).

**Autocrítica honesta:** la versión actual de Open Brain (ver `src/index.css` y `src/App.tsx`)
tiene varios de estos tells. Este documento fija el sistema al que migramos y el criterio para
que cada efecto se **gane su sitio** en vez de estar por defecto.

## 1. Principios

1. **Un acento, con significado.** El rosa (`--brand`) marca *lo interactivo y lo vivo del RAG*
   (fuente activa, cita, streaming). No es decoración de fondo. Si todo es acento, nada lo es.
2. **Jerarquía por espacio y peso tipográfico, no por color/glow.** El contraste lo hace la
   escala, no un halo.
3. **El movimiento es información.** Se anima lo que *cambia de estado* (un ping OK, un token
   llegando). Presupuesto: **una** animación ambiental como máximo por vista.
4. **Tokens, no números mágicos.** Todo tamaño, espacio, radio, sombra y duración sale de una
   escala nombrada. Si un valor no está en la escala, la pregunta es por qué.
5. **Densidad de herramienta, no de landing.** Es un panel de trabajo: información legible y
   compacta antes que efecto.

## 2. Tokens (fuente única: [`src/index.css`](../src/index.css))

### Color — roles, no nombres de color
Los tokens se nombran por **función**, para poder recolorear sin renombrar. El sistema es
oscuro por diseño (herramienta de escritorio, sesiones largas), con el acento como única fuente
de saturación fuerte.

| Rol | Uso | Regla |
|---|---|---|
| `--bg-base` / `--bg-raised` | fondo de app / de tarjeta | dos niveles de elevación, no cinco |
| `--fg` / `--fg-muted` | texto primario / secundario | contraste AA sobre `--bg-base` |
| `--brand` (+ `-strong`) | acento interactivo y "vivo" | ≤ ~10 % del pixel-área de una vista |
| `--border` | separadores y bordes | translúcido, bajo contraste |
| `--ok` / `--warn` / `--err` | estado de servidores/APIs | semántico, nunca decorativo |

### Escala tipográfica (paso ~1.2, Inter + Geist Mono)
`--text-xs .75 · --text-sm .875 · --text-base 1 · --text-lg 1.125 · --text-xl 1.375 · --text-2xl 1.75` (rem).
Regla: **no** microtipografía por debajo de `--text-xs`; el `tracking` amplio se reserva a
etiquetas de estado cortas, no a texto corrido.

### Espacio (escala de 4 px) y radio
`--space-1 4 · -2 8 · -3 12 · -4 16 · -6 24 · -8 32` (px). Radios: `--radius-sm 6 · -md 10 · -lg 16`.
Todo padding/gap/margen sale de aquí — se acabaron los `py-0.5` sueltos.

### Elevación (sombra, no glow de color)
`--elev-1` sutil para tarjetas, `--elev-2` para popovers. La profundidad la da una sombra neutra;
el color se reserva para el acento y el estado.

### Movimiento (presupuesto)
`--dur-fast 120ms · --dur-base 200ms · --dur-slow 320ms`, easing `--ease-out`. Los *loops*
ambientales (`shimmer`, `pulse`, `float`) quedan como clases **opt-in** y de uso escaso — la regla
1-por-vista se aplica en la migración de componentes.

## 3. Qué se retira / se reduce

- El **gradiente de texto** deja de ser el estilo por defecto de títulos; se limita a la marca.
- **Glass** solo donde hay superposición real (popovers/overlays), no en tarjetas planas.
- **Glow de color** → sombra neutra (`--elev-*`); el color se reserva a acento/estado.
- Números mágicos de tamaño/espacio → tokens de §2.

## 4. Estado de la migración (honesto)

- [x] **Tokens formalizados** en `src/index.css` como fuente única, con su porqué en comentarios.
      Paridad visual: los valores no cambian, se **nombran** y documentan.
- [x] **Shell + pantalla Brain migrados y verificados** (dev server + QA visual antes/después):
      retirado el badge "LIVE" y las 3 animaciones ambientales *always-on*, status dots a color
      sólido, micro-tipografía a escala legible, glow del empty-state a estático, fondo atenuado,
      `prefers-reduced-motion`. `npm run build` verde, consola limpia.
- [ ] Resto de tabs (`TabConfig/BrainChat/Servidores/Apis/MCP` + internos de `TabConocimiento`):
      **con QA visual en la app de escritorio** (su contenido está *gated* a Electron y no se ve en
      navegador — migrarlo a ciegas dejaría la UI a medias). Inventario y prioridades en el backlog.
- [ ] Borrar `components/NeuralBackground.tsx` (código muerto + arquetipo del tell).

> Inventario exhaustivo y priorizado: **[`design-migration-backlog.md`](design-migration-backlog.md)**.
> Criterio rector: **hacer visible la intención, sin fingir un rediseño terminado.** Mejor un
> sistema documentado y una migración por fases que un re-tema a medias.
