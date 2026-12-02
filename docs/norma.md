# La norma: Claude lee siempre el Brain y escribe siempre en él

Objetivo (22-nov-2026): que consultar el Brain antes de actuar y registrar al terminar no dependa
de que el modelo se acuerde. Lo imponen el servidor MCP y los hooks de Claude Code.

## Piezas

| Pieza | Dónde | Qué hace |
|---|---|---|
| `abrir_proyecto` | servidor MCP · `lib/norma/proyecto.mjs` | Resumen de arranque (< 2 KB): reglas vigentes, pendientes abiertos, últimas entradas, por dónde empezar |
| `registrar` | servidor MCP · `lib/norma/bitacora.mjs` | Añade una entrada fechada a la bitácora del proyecto (un artefacto por mes). Nunca sobrescribe; numera pendientes `p-N`; varias llamadas de una sesión amplían la misma entrada |
| `instructions` | `lib/norma/herramientas.mjs` | La norma en el `initialize` del servidor (Claude Code la carga al empezar cada sesión) |
| Freno de `update_ki` | `lib/norma/guardas.mjs` | Rechaza sustituir un cuerpo por otro mucho más corto salvo `reemplazar: true`; siempre deja copia en `_papelera/update_ki/` |
| Freno de `create_ki` | `lib/norma/herramientas.mjs` | El título debe empezar por un hub válido (`[ref]`…), salvo `sin_hub: true` |
| Hooks | `scripts/norma/hook.mjs` · `lib/norma/candados.mjs` | Ver tabla siguiente |
| Estado por sesión | `lib/norma/estado.mjs` | `~/.openbrain/norma/sesiones/<id>.json`: lecturas, ediciones, lo que falta por registrar |
| CLI de reserva | `scripts/brain-cli.mjs` | `abrir`, `buscar`, `leer`, `registrar` sin MCP; los candados la aceptan igual |
| Medición | `scripts/brain-adherencia.mjs` | % de sesiones que leen antes de editar y que registran, sobre las transcripciones |

Los frenos de escritura solo se aplican a los clientes LLM conocidos (Claude, Cursor, Antigravity…,
ver `clienteConFrenos`). Una app propia que llama sin `clientInfo` o con el nombre genérico del SDK
(«mcp») funciona como antes.

## Hooks

| Evento | Orden | Efecto |
|---|---|---|
| SessionStart | `inicio` | Inyecta el resumen del proyecto de la carpeta (≤ 1.500 caracteres) |
| UserPromptSubmit | `mensaje` | Titulares de fichas pertinentes (acuerdo léxico + semántico y coseno ≥ 0,88) y recordatorio de lo no registrado |
| PreToolUse (`Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`) | `antes` | Candado de lectura: no se modifica un fichero sin haber consultado el Brain en la sesión |
| PostToolUse (`mcp__open-brain__.*`) | `despues` | Apunta lecturas y registros |
| Stop | `parar` | Candado de escritura: no se termina el turno con cambios sin registrar |
| SessionEnd | `fin` | Red de seguridad: entrada automática mínima si la sesión se cierra sin registrar |

Qué cuenta como leer, registrar o modificar lo define `clasificarLlamada` en
`lib/norma/transcripcion.mjs`; la medición usa la misma función.

## Modos e interruptor

`~/.openbrain/norma.json`:

- `interruptor`: `auto` (sigue `despliegue`) · `off` · `aviso` · `candado`.
- `despliegue`: reglas por fecha y ámbito (`todo` o lista de ids de proyecto).
- `proyectos`: carpeta → proyecto → hub.
- `lectura.caducaHoras`: una consulta al Brain vale ese tiempo (por defecto 4 h; 0 = no caduca).
  Pasado, el candado de lectura se vuelve a cerrar hasta que la sesión consulte otra vez.
- `proyectoPorDefecto`: id del proyecto a cuya bitácora va la entrada automática de una sesión
  que se cierra sin registrar y sin proyecto conocido (las que se abren en el Escritorio).
- La variable de entorno `OPENBRAIN_NORMA=off|aviso|candado` manda sobre todo lo anterior.

En **aviso** no se bloquea nada: el modelo recibe el aviso como contexto y queda apuntado en
`~/.openbrain/norma/avisos.jsonl`. En **candado** se deniega o se bloquea, con tres salidas
siempre abiertas: tope de denegaciones (`lectura.maxDenegaciones`), tope de bloqueos por sesión
(`escritura.maxBloqueosPorSesion`) y fallo en abierto (cualquier error del hook es silencio y
código 0; queda en `errores.log`). Las sesiones programadas nunca se bloquean.

Desde el 29-nov-2026 el candado rige en todos los proyectos (decisión de Nacho): en tres días de
modo aviso hubo sesiones con más de veinte ediciones y ninguna consulta, así que el aviso solo no
obliga.

## Comprobar que funciona

```bash
npm run norma:doctor                       # ¿está puesta y obliga? hooks, norma.json, MCP y prueba real de los candados
npm test                                   # test/norma-*.test.mjs y test/mcp-norma.test.mjs
npm run norma:adherencia -- --dias 7       # cumplimiento medido sobre las transcripciones
touch ~/.openbrain/norma/sonda/ACTIVA      # vuelca el último payload real de cada hook en esa carpeta
```

Como la norma falla en abierto, un hook roto o borrado de `settings.json` la apagaría sin ruido.
Por eso el mantenimiento diario ejecuta el doctor, deja el resultado en
`~/.openbrain/norma/doctor.json` y, si hay fallos, el hook de inicio los enseña al abrir sesión.


## Dónde corre: el motor instalado

Los hooks, el servidor MCP y el daemon de búsqueda NO se ejecutan desde el repo, sino desde una
copia instalada en el disco interno, `~/.openbrain/motor` (`lib/`, `scripts/` y dependencias). El
repo vive desde el 2-dic-2026 en un disco externo USB: si el Brain dependiera de él, desenchufarlo
apagaría la norma y dejaría a Claude sin Brain. Además, lo que se edita no es lo que está en marcha.

```bash
npm run motor:instalar                 # tras cambiar algo del motor: copia y relanza el daemon
npm run motor:instalar -- --enlazar    # además apunta hooks y MCP de Claude a la copia (una vez)
```

El doctor avisa si los hooks corren desde un disco externo o si la copia instalada va por detrás
del repo (`~/.openbrain/motor/motor.json` guarda el commit instalado).
