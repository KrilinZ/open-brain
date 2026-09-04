# Walkthrough de arquitectura — guion (8–10 min)

> Guion para grabar un recorrido en vídeo (Loom/QuickTime). El vídeo lo grabas tú; aquí está el
> **qué mostrar, en qué orden y qué decir** para que el recorrido cuente una historia de ingeniería,
> no una demo de features. Regla: en cada parada, enseña el **código real** y di la **decisión** y su
> **porqué**, no lo que hace la pantalla.

## Antes de grabar
- Abrir el repo en el editor + una terminal con `npm test` listo.
- Tener a mano: [ADR 0001](adr/0001-recuperacion-hibrida-rrf.md), el [postmortem](postmortems/2026-09-04-redaccion-credenciales-sin-prefijo.md), y `git log --oneline -8`.
- Objetivo narrativo: *"esto no es vibe coding — hay decisiones, invariantes y auditorías."*

## Ruta

**1. El problema y el principio rector (30 s)**
- "Es un segundo cerebro local-first: chateas con tus 400+ notas y responde citando fuentes reales."
- El principio: **la recuperación es local; solo el prompt final sale, minimizado y redactado.**
  Enseña el diagrama del README.

**2. El flujo de una query, en el código (3 min) — el corazón**
- `lib/rag/orchestrator.mjs · prepare()`. Recórrelo de arriba abajo:
  - Rama léxica **siempre** (`retrieve`), rama vectorial **si el índice está listo** → `engine` híbrido/léxico.
  - `rrf([lex, vec], k0=60)`: *"fusiono por rango, no por score, porque BM25 y coseno no son comparables."* → remite al **ADR 0001**.
  - `capPerKI` (diversidad) → presupuesto de chars → `redactSecrets` → `wrapUntrusted` → validación de citas.
- Punto clave a verbalizar: **degradación elegante**. "Si el vector no está caliente, no rompo: caigo a léxico."

**3. La decisión de arquitectura (1 min)**
- Abre el **ADR 0001**. Lee la tabla de alternativas: por qué RRF y no suma ponderada, por qué híbrido
  y no solo-vectorial. Menciona lo que **falta** (reranker, tunear `k0` con evals) — la honestidad vende.

**4. Seguridad como propiedad, no como parche (2 min) — el momento fuerte**
- Abre el **postmortem**. Cuéntalo: *"en mi propia auditoría adversarial encontré que la redacción era
  un allowlist de prefijos; los secretos del vault sin prefijo se colaban al LLM."*
- Enseña `lib/rag/sensitivity.mjs` (los patrones etiqueta+valor) y `git show a6990d1`.
- Corre `npm test` en vivo → verde. Señala el test de **cero falsos positivos**: *"redacto secretos sin
  comerme prosa normal — eso también está fijado."*
- Frase: **"para seguridad, fail-closed: ante la duda, no envío."**

**5. Rigor visible (1 min)**
- `git log --oneline`: commits atómicos con el *porqué* en el mensaje.
- `.github/workflows/ci.yml`: secret-scan de todo el árbol → tests → build en cada push.
- La tabla *hallazgo→causa raíz→invariante→fix* del README.

**6. Honestidad sobre lo pendiente (30 s)**
- "El sistema de diseño está documentado (`docs/DESIGN.md`) y la migración visual va por fases, con QA,
  no a ciegas." "Faltan evals de retrieval para tunear `k0`." Cerrar en que **sé lo que falta y por qué**.

## Si preguntan en la entrevista
- *"Explícame este trozo"* → el RRF: rango, no score; scale-free; degrada a léxico.
- *"¿Un bug difícil?"* → el near-miss de exfiltración: allowlist fail-open → fail-closed + test.
- *"¿Y el diseño?"* → nombra los *tells* del "estético IA por defecto" y enseña `DESIGN.md`: sé
  distinguir un sistema con decisiones de uno generado.
