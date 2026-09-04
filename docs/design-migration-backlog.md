# Backlog de migración visual — de "estética IA por defecto" a sistema con decisiones

> Inventario **exhaustivo** producido por una auditoría paralela (un agente por fichero) el
> 2026-09-04, cruzado con [`DESIGN.md`](DESIGN.md). Cada ítem cita fichero + línea. Esto NO es
> aspiracional: es la lista de trabajo real, priorizada por *visibilidad × severidad*.
>
> Criterio de ejecución (de `DESIGN.md`): migrar **con QA visual**, por unidades coherentes; no
> a ciegas ni a medias. Las tabs cuyo contenido está *gated* a Electron no se pueden verificar en
> el navegador — se migran cuando se puedan ver (app de escritorio), no antes.

## ✅ Hecho y verificado (esta iteración)

Unidad: **el shell + la pantalla Brain vacía** (lo que se ve primero; 100 % verificable en navegador).

| Cambio | Fichero | Efecto |
|---|---|---|
| Tokens de diseño formalizados (fuente única, por rol) | `src/index.css` · `680e98d` | base del sistema |
| Retirado el badge decorativo **"LIVE"** | `src/App.tsx` | −1 tell alto |
| Retiradas las 3 animaciones ambientales *always-on* (glow del logo, pulse de status dots, pulse LIVE) → estáticas | `src/App.tsx` | presupuesto de movimiento: 3→0 |
| Status dots a **color sólido** (el color ya comunica el estado; el pulse se multiplicaba por dot) | `src/App.tsx` | −ruido |
| Microtipografía `text-[8px/9px/10px]` → escala legible; `--fg-muted` en labels de datos | `src/App.tsx` | legibilidad |
| Glow animado del cerebro (empty-state) → **glow único y estático**; label en caja normal | `src/components/tabs/TabConocimiento.tsx` | −1 tell alto |
| Fondo neón atenuado (0.10/0.08 → 0.06/0.05) | `src/App.tsx` | contención |
| `@media (prefers-reduced-motion)` desactiva loops | `src/index.css` | accesibilidad/intención |
| Import `motion` muerto eliminado | `src/App.tsx` | limpieza |
| **Borrado `NeuralBackground.tsx`** (huérfano, arquetipo del tell) | — · `ff4536a` | −código muerto |
| **Retiradas utilidades CSS muertas** (`.glass/.shimmer-text/.pulse-pink/.float/.project-group`, 0 uso) | `src/index.css` · `ff4536a` | −0.9 kB CSS, −tells |
| Panel izquierdo Brain (stats, `NEW_KI`, empty) a escala legible, sin glow | `TabConocimiento.tsx` · `c5fb0ac` | −glow, +legibilidad |

Verificado: `npm run build` verde · consola sin errores de JS · QA visual (antes/después).
Alineado con el especialista [[diseñador-de-producto-y-visual-2026-1784230241640]]: *"nombra por
rol/semántica, no por apariencia"*, *"sistema antes que pantalla"*.

> **Estado de commit (honesto):** `src/index.css`, `TabConocimiento.tsx` y estos docs se commitean
> limpios. **`src/App.tsx` queda en árbol de trabajo, sin commitear**, porque el fichero ya tenía
> tu WIP de la pestaña *CURRO* (import + tipo + entrada TABS + render) y no se puede separar sin
> `git add -p` interactivo. Se commitea contigo, o al integrar el refactor de TabCurro.

## 🔜 Pendiente — por prioridad

Severidad = nº de tells `alto/medio/bajo` que halló la auditoría.

### P1 · Gradiente neón como identidad de TODO control interactivo
El tell más caro: el gradiente `#ff2d78→#a020f0` (que solo debería ser el wordmark) se usa como
fondo de toggles, botones y burbujas en varias tabs. **Acción:** reservar el gradiente para la
marca; los controles usan `--brand` sólido (o `--brand-strong` en hover).

| Fichero | tells (a/m/b) | Focos (línea) | Estado |
|---|---|---|---|
| `tabs/TabConfig.tsx` | 3/4/4 | toggle L26 · Guardar L200 · Reindexar L294 · barra progreso L303 | ✅ **HECHO** (`93a04c7`), QA en app real |
| `tabs/TabServidores.tsx` | 8/9/4 | micro-tipografía labels · (tarjetas status y glass form = deuda menor) | ✅ **HECHO** (`89829e9`), QA en app real (VPS Contabo/Hetzner). Queda: glass del form de alta y gradientes status (deuda menor, semánticos) |
| `tabs/TabBrainChat.tsx` ⚠️WIP | 5/6/3 | botón acción L321 · burbuja usuario L346 · halo drop-shadow L332 (always-on) | bloqueado por WIP |
| `tabs/TabApis.tsx` ⚠️WIP | 7/8/12 | tarjetas `from-{emerald,amber,red}-950` · glass L28 · glow badges L112-114 | bloqueado por WIP |

> **Nota de la sesión de QA de escritorio (2026-09-04):** `TabConfig` migrado y verificado en la
> app real (Electron dev, gradiente→sólido antes/después). `TabServidores` y `TabMCP` (P3) quedaron
> pendientes: la ventana dev abrió fuera de pantalla (posición heredada de un monitor externo) y la
> captura salía en perspectiva/miniatura, con el hit-test cayendo en el canvas React — navegar por
> las tabs fue poco fiable. Se retoma con la ventana fijada en pantalla o con control de pantalla completa.

### P2 · Glow de color + micro-tipografía en la pantalla Brain
`tabs/TabConocimiento.tsx` (11/9/1): constantes `PINK`/`CYAN` hardcodeadas (L12-15) usadas como
`GLOW_*`, `textShadow`, `boxShadow`. **Panel izquierdo hecho** (`c5fb0ac`: stats/NEW_KI/empty sin
glow, tipografía legible). **Falta** (requiere datos/QA con KIs cargados): tarjetas de KI (L212
`boxShadow`), tags `text-[8px]`, y el visor de artefactos. **Acción:** `--brand`/`--fg-muted`/`--elev-*`.

### P3 · Micro-tipografía en mayúsculas + tracking (tab MCP) — ✅ HECHO (`89829e9`)
`tabs/TabMCP.tsx` (4/5/3): `font-black tracking-widest`→`font-semibold tracking-wide` y piso
`text-[10px]` en nav de secciones, headers (CODING STYLE, LEARNED PATTERNS) y labels. QA en app real.

### P4 · Utilidades de `index.css` que no consumen tokens — ✅ HECHO (`ff4536a`)
`.glass`, `.shimmer-text`, `.pulse-pink`, `.float`, `.project-group`: resultaron **0 uso** en todo
el código → eran CSS muerto, **eliminadas** (no había que migrarlas, solo borrarlas).

### P5 · Código muerto — ✅ HECHO (`ff4536a`)
`components/NeuralBackground.tsx` (red neuronal animada full-screen, arquetipo del tell, huérfano)
**borrado**.

### ⚠️ WIP de Nacho (no tocar hasta que aterrice su refactor)
- `tabs/TabCurro.tsx` (untracked): identidad **ámbar/naranja fuera de marca** (L109,141) + badge
  "INTEL EN LÍNEA" (L82) + 2 anims always-on. Alinear a `--brand` cuando se integre.
- `tabs/TabBrainChat.tsx`, `tabs/TabApis.tsx`: tienen cambios sin commitear; migrar coordinado.

## Método
La auditoría se corrió como workflow (un agente por fichero → salida estructurada de tells + mapeo
a tokens). 11/12 ficheros con resultado; `TabCurro` falló el schema y se leyó a mano. El objetivo
no es "quitar el rosa" — es que cada efecto se **gane su sitio** en vez de estar por defecto.
