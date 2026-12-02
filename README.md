<div align="center">

<img src="src/assets/logo-brain.png" alt="Open Brain" width="120" />

# 🧠 Open Brain

### Tu segundo cerebro con IA — RAG conversacional sobre tu propio conocimiento, local-first

Habla con tus **400+ Knowledge Items** como si fueran una persona. Búsqueda **semántica local**, chat con streaming vía **OpenRouter**, e ingesta de **webs y documentos** — todo desde una app de escritorio con estética Neural OS, sin que tus datos vivan en la nube de nadie.

<br/>

[![Version](https://img.shields.io/badge/v2-Brain_Conversacional-ff2d78?style=for-the-badge&logo=electron&logoColor=white)](#)
[![macOS](https://img.shields.io/badge/macOS-Apple_Silicon-000000?style=for-the-badge&logo=apple&logoColor=white)](#-instalación)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![OpenRouter](https://img.shields.io/badge/LLM-OpenRouter-a020f0?style=for-the-badge)](https://openrouter.ai/)
[![Local RAG](https://img.shields.io/badge/Embeddings-100%25_Local-22c55e?style=for-the-badge)](#-cómo-funciona-el-rag)
[![License](https://img.shields.io/badge/MIT-informational?style=for-the-badge)](#-licencia)

</div>

---

## ✨ Qué es

**Open Brain** es una aplicación de escritorio (Electron + React) que convierte tu conocimiento acumulado en un **asistente conversacional fundamentado**. Guarda tus notas técnicas, auditorías, decisiones y aprendizajes como *Knowledge Items* (KIs) y luego **chateas con ellos**: la IA recupera los fragmentos relevantes, responde citando las fuentes, y aprende de lo que le vas subiendo.

El principio rector es la **privacidad**: la recuperación (búsqueda + embeddings) ocurre **entera en tu máquina**; solo el prompt final va al modelo de OpenRouter que tú elijas — y aun así, con los secretos redactados antes de salir.

## 🚀 Capacidades

| Pestaña | Qué hace |
|---|---|
| 🧠 **Brain** | Explora, crea y gestiona tus Knowledge Items (KIs). |
| 💬 **Chat** | Chat con **streaming** fundamentado en tu Brain (RAG). Cita fuentes `[[ki-id]]` clicables, selector de modelo, saldo en vivo, y botón *Guardar en Brain*. |
| 📥 **Ingesta** | Pega una **URL** → extrae, resume con IA y guarda como KI. Arrastra **PDF / DOCX / TXT / MD** → se convierten en KIs indexados. |
| 🔌 **MCP** | Servidor MCP que expone tus KIs a Claude, Antigravity u otros agentes. |
| 🖥️ **Servidores** | Estado en vivo de tus VPS y servicios. |
| 🔑 **APIs** | Panel de APIs con saldos y alertas — **keys cifradas**, nunca en claro. |
| ⚙️ **Ajustes** | Configura OpenRouter (key cifrada en Keychain), modelo, privacidad, y reindexado semántico. |

## 🏗️ Arquitectura

```mermaid
flowchart TD
    subgraph Renderer["🖥️ Renderer (React 19)"]
        UI["Tabs: Brain · Chat · Ingesta · Ajustes …"]
    end
    subgraph Preload["🔒 preload.cjs (contextBridge)"]
        Bridge["window.antigravity.* (IPC seguro)"]
    end
    subgraph Main["⚙️ Proceso Main (Electron)"]
        RAG["RAG orchestrator<br/>léxico + vectorial (RRF)"]
        OR["Cliente OpenRouter<br/>(streaming SSE)"]
        SEC["secure-store<br/>(safeStorage / Keychain)"]
        ING["Ingesta<br/>(fetch SSRF-safe + parse)"]
        KI["ki-store (CRUD)"]
    end
    subgraph Vault["📁 ~/.openbrain (tu disco)"]
        K["knowledge/ (KIs)"]
        V["vector-index.json"]
        S["secrets.enc (cifrado)"]
        C["config.json"]
    end

    UI <--> Bridge <--> Main
    RAG --> KI --> K
    RAG --> V
    OR -->|prompt fundamentado + redactado| Cloud["☁️ OpenRouter (modelo que elijas)"]
    SEC --> S
    ING --> KI
    KI --> K
```

## 🔍 Cómo funciona el RAG

El chat no "alucina" sobre tu conocimiento: lo **recupera de verdad**.

```mermaid
flowchart LR
    Q["Tu pregunta"] --> LEX["Búsqueda léxica<br/>(accent-folding)"]
    Q --> EMB["Embedding local<br/>(multilingual-e5)"]
    EMB --> VEC["Vector store<br/>(cosine)"]
    LEX --> RRF["Fusión RRF"]
    VEC --> RRF
    RRF --> CTX["Contexto (presupuesto de tokens)"]
    CTX --> RED["Redacción de secretos +<br/>anti prompt-injection"]
    RED --> LLM["OpenRouter → respuesta con citas [[ki-id]]"]
```

- **Híbrido**: combina coincidencia léxica (con plegado de acentos, para que *"auditoria"* encuentre *"Auditoría"*) y **similitud semántica** (encuentra *"proteger el servidor"* aunque el KI diga *"hardening"*).
- **Embeddings 100% locales** con `@huggingface/transformers` (WASM, modelo multilingüe) — sin módulos nativos, sin `sqlite-vec`: un simple índice JSON + cosine, instantáneo a esta escala.
- **Citas verificadas**: solo se aceptan `[[id]]` que correspondan a KIs realmente enviados al modelo.

## 🛡️ Privacidad y seguridad

Diseñado con honestidad, no con humo:

- 🔐 **Keys cifradas en el Keychain de macOS** (`safeStorage`). El renderer **nunca** ve una API key; `ag:get-apis` devuelve solo máscara + `hasKey`.
- 🧠 **Recuperación local**: la búsqueda y los embeddings no salen de tu Mac. Solo el prompt final fundamentado se envía al modelo que elijas.
- ✂️ **Redacción de secretos** salientes: keys, tokens, JWT y emails se enmascaran antes de ir a la nube (configurable).
- 🧱 **Anti prompt-injection**: el contexto de tus KIs se envuelve en `<contexto_brain>` con instrucción de tratarlo como datos, nunca como órdenes.
- 🌐 **Ingesta con guarda anti-SSRF**: bloquea IPs privadas, loopback, link-local y endpoints de metadata cloud; valida cada redirect.
- 📦 **DMG vacío garantizado**: un guard de build aborta el empaquetado si detecta KIs, keys o datos personales. Tu vault vive siempre en `~/.openbrain`, jamás dentro del `.app`.
- 🪝 **Pre-commit secret-scan**: un hook de git bloquea commits que contengan secretos.

> **Nota honesta:** el chat usa un LLM en la nube (OpenRouter), así que el *prompt fundamentado* sí sale de tu máquina (minimizado y redactado). Para cero-nube, activa el modo *solo-local* en Ajustes (recuperación sin generación).

## 🧪 Rigor: tests, CI y auditorías adversariales

El motor de recuperación no se construyó a ojo: cada bug de correctitud se reprodujo, se
arregló y se **fijó con un test o un invariante** para que no vuelva. `npm test` (batería
`node:test`, cero dependencias) y el CI (`.github/workflows/ci.yml`: secret-scan de todo el
árbol → tests → typecheck+build) corren en cada push.

```bash
npm test          # regresiones fijadas (plurales, redacción de secretos, desborde de chunks)
npm run build     # tsc -b (typecheck) + vite
```

**Auditorías adversariales — hallazgo → causa raíz → invariante → dónde se arregló:**

| Hallazgo | Causa raíz | Invariante / fix | Dónde |
|---|---|---|---|
| **Regresión de plurales** (569 pares del corpus dejaban de casar) | cortar siempre `-es` colapsaba `bases`→`bas` mientras `base` seguía `base` | singular↔plural deben casar; `pluralVariants()` genera **ambas** candidatas | `lib/rag/normalize.mjs` · `test/normalize.test.mjs` |
| **Exfiltración de credenciales** al LLM remoto | la redacción solo cubría claves **con prefijo**; los secretos del vault sin prefijo salían íntegros por la expansión de contexto | ante la duda, **no enviar**: redacción de credenciales etiquetadas, sin falsos positivos sobre prosa | `lib/rag/sensitivity.mjs` · `test/sensitivity.test.mjs` |
| **RRF que nunca fusionaba** | léxico troceaba 1000/150 y vectorial 900/120 → las firmas de dedup jamás coincidían | chunking **canónico compartido** (`CHUNK_MAX_CHARS/OVERLAP`) entre ambas ramas | `lib/rag/chunk.mjs` |
| **Chunks por encima del tope** (236 chunks >900 en prod) | el solape de cola empujaba el chunk por encima de `maxChars` | ningún chunk supera `maxChars`, ni con solape | `lib/rag/chunk.mjs` · `test/chunk.test.mjs` |
| **51,5 % del corpus no buscable** | `MAX_CHUNKS_PER_KI=12` indexaba solo ~10.800 chars/KI | el tope es un **cortafuegos** contra un KI patológico, no un límite operativo (600) | `lib/rag/indexer.mjs` |
| **Crash del servidor MCP** | un `tools/call` sin `params` mataba el proceso (async sin `.catch`) | toda petición se aísla; el server drena las peticiones en vuelo | `scripts/mcp-ki-server.mjs` |

**Decisiones de arquitectura (con su porqué):**

- **Retrieval híbrido BM25 + vectorial + RRF**, no solo-vectorial: el léxico gana en nombres propios, siglas, códigos y jerga exacta.
- **Embeddings 100 % locales** (`@huggingface/transformers`, WASM): sin claves, los datos no salen de la máquina, y **degrada con elegancia a léxico** si el embebedor falta.
- **Cero dependencias nativas**: rompen la notarización del `.dmg` de macOS — por eso se descartó cuantizar con módulos nativos hasta ~100× de crecimiento (punto de equilibrio medido, no supuesto).
- **Vectores Float32/base64 unitarios**: el coseno se reduce a producto escalar; el índice pasó de 27 MB a ~17 MB con más chunks.

**Documentación de ingeniería** (el *porqué*, no solo el *qué*):

- 📐 [`docs/adr/`](docs/adr/) — Architecture Decision Records. [ADR 0001](docs/adr/0001-recuperacion-hibrida-rrf.md): recuperación híbrida + RRF, con alternativas y consecuencias.
- 🔬 [`docs/postmortems/`](docs/postmortems/) — postmortems blameless. [Redacción de credenciales](docs/postmortems/2026-09-04-redaccion-credenciales-sin-prefijo.md): un near-miss de exfiltración cazado en auditoría propia.
- 🎨 [`docs/DESIGN.md`](docs/DESIGN.md) — sistema de diseño y tokens (y autocrítica de la "estética IA por defecto").
- 🎥 [`docs/ARQUITECTURA-walkthrough.md`](docs/ARQUITECTURA-walkthrough.md) — guion del recorrido de arquitectura.

## 📦 Instalación

Requisitos: **Node 20+**, macOS Apple Silicon (para el `.dmg`; el core corre en cualquier plataforma Electron).

```bash
git clone https://github.com/KrilinZ/open-brain.git
cd open-brain
npm install

# Desarrollo (Vite + Electron con hot-reload)
npm run app:dev

# Empaquetar la app de escritorio (.app + .dmg, Apple Silicon)
npm run app:build
```

Al primer arranque, un onboarding te pide tu **API key de OpenRouter** (se guarda cifrada). Consíguela en [openrouter.ai/keys](https://openrouter.ai/keys).

## ⚙️ Configuración

Todo se gestiona desde la pestaña **Ajustes** (nada de editar JSON a mano):

- **OpenRouter**: key (cifrada), modelo por defecto (`openai/gpt-4o-mini` recomendado para no drenar saldo), y prueba de conexión con saldo en vivo.
- **Privacidad**: toggles de *solo-local*, *enviar contexto de KIs*, *redactar secretos*.
- **Búsqueda semántica**: botón **Reindexar** con barra de progreso (construye/actualiza el índice de embeddings local).

## 🗂️ Estructura del proyecto

```
main.js                 # Proceso main de Electron (IPC handlers)
preload.cjs             # Puente seguro renderer ↔ main
main/                   # secure-store (Keychain) · config-store
lib/
  ├─ openrouter-chat.mjs   # Cliente OpenRouter (streaming SSE, 0 deps)
  ├─ ki-store.mjs          # CRUD canónico de KIs
  ├─ rag/                  # normalize · chunk · retriever · embedder ·
  │                        # vector-store · orchestrator · vector-index
  └─ ingest/               # fetcher (anti-SSRF) · extract · doc-parse
scripts/                # mcp-ki-server · ki-reconcile · verify-clean-build · secret-scan
src/                    # React 19 + Tailwind + framer-motion
  └─ components/tabs/    # TabBrainChat · TabIngesta · TabConfig · …
~/.openbrain/           # 📁 Tu vault (KIs, índice, config, secrets.enc) — fuera del repo
```

## 🔌 Herramientas CLI

```bash
npm run ki:mcp            # Servidor MCP (expone tus KIs a Claude/Antigravity)
npm run ki:reconcile      # Reconcilia/unifica stores de KIs (dry-run)
npm run verify:clean      # Comprueba que ningún dato sensible se colaría en el DMG
```

## 🧰 Stack

**Electron 41** · **React 19** · **Vite** · **TailwindCSS** · **framer-motion** · **OpenRouter** (LLM) · **@huggingface/transformers** (embeddings locales, WASM) · **Readability + Turndown + pdf-parse + mammoth** (ingesta) · **MCP** (JSON-RPC).

## 🗺️ Estado

Todas las fases del roadmap están hechas y verificadas:

- ✅ Rescate y unificación de KIs (single source of truth)
- ✅ Cimiento: seguridad + config + DMG vacío
- ✅ Motor de chat OpenRouter (streaming)
- ✅ Brain Chat (MVP conversacional)
- ✅ RAG con citas y *Guardar en Brain*
- ✅ Búsqueda semántica local (embeddings)
- ✅ Ingesta web + documentos

## 📄 Licencia

MIT © Nacho López ([KrilinZ](https://github.com/KrilinZ))

<div align="center">
<br/>
<sub>Construido con obsesión por la privacidad y el conocimiento que no se pierde. 🧠</sub>
</div>
