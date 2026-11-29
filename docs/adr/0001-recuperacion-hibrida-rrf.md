# ADR 0001 — Recuperación híbrida (BM25 léxico + vectorial denso) fusionada con RRF

- **Estado:** Aceptada
- **Fecha:** 2026-09-04
- **Decisores:** Nacho López
- **Ámbito:** motor de recuperación del RAG (`lib/rag/`)
- **Código de referencia:** [`orchestrator.mjs`](../../lib/rag/orchestrator.mjs) · [`retriever.mjs`](../../lib/rag/retriever.mjs) · [`vector-index.mjs`](../../lib/rag/vector-index.mjs)

## Contexto y problema

Open Brain responde citando fragmentos reales del vault del usuario (~400+ KIs, español técnico
mezclado con siglas, nombres propios, rutas, comandos y jerga). Necesitamos un recuperador que:

1. Acierte en **coincidencia exacta** (siglas `RRF`, nombres `ActiveCampaign`, rutas `~/.openbrain`,
   IDs de KI) — donde el léxico es imbatible.
2. Acierte en **paráfrasis semántica** (que *"proteger el servidor"* encuentre un KI que dice
   *"hardening"*) — donde el vector denso gana.
3. **Degrade con elegancia**: la app es local-first y arranca en frío; el índice vectorial puede
   no estar construido todavía, o el embebedor WASM puede no estar disponible. En ese caso el chat
   debe seguir funcionando, no romperse.

La pregunta de diseño no es *"¿léxico o vectorial?"* sino **cómo combinar dos rankings cuyos
scores no son comparables**: BM25 devuelve un score no acotado que depende del IDF del corpus;
el coseno vive en `[-1, 1]`. Sumarlos directamente no tiene sentido dimensional.

## Decisión

Recuperar por las **dos vías en paralelo** y fusionarlas con **Reciprocal Rank Fusion (RRF)**,
que opera sobre **rangos**, no sobre scores:

```
score(doc) = Σ_lista  1 / (k0 + rank_lista(doc) + 1)      con k0 = 60
```

Implementación real (`orchestrator.mjs`):

- **Rama léxica (siempre):** `retrieve()` — BM25 (`k1=1.5`, `b=0.75`) sobre fragmentos, con
  plegado de acentos y stemming singular↔plural, más un empujón por coincidencia en el título.
- **Rama vectorial (si `vectorIndex.status().ready`):** embedding local de la query
  (`multilingual-e5-small`, 384-dim, WASM) + coseno contra el vector-store.
- **Fusión:** `rrf([lex, vec], k0=60)` deduplica por `kiId | text[:80]` y suma las contribuciones
  recíprocas de cada lista.
- **Degradación:** si el índice vectorial no está listo, `engine = 'léxico'` y la salida se
  construye solo con la rama BM25 (a la que se le asignan scores RRF uniformes para que el
  resto del pipeline sea idéntico). El chat nunca depende de que el vector esté caliente.
- Tras fusionar: tope de diversidad `capPerKI(fused, maxPerKI=2, topN=6)` → presupuesto de
  caracteres → **redacción de secretos** (ver [postmortem 2026-09-04](../postmortems/2026-09-04-redaccion-credenciales-sin-prefijo.md))
  → envoltura anti prompt-injection → validación de citas.

## Alternativas consideradas

| Opción | Por qué no (todavía) |
|---|---|
| **Suma ponderada** `α·cos + β·bm25` | Exige **calibrar dos escalas incomparables** (BM25 no acotado vs coseno `[-1,1]`) y esa calibración es frágil: cambia con el corpus, con la longitud de la query y con el idioma. RRF es *scale-free* por construcción. |
| **CombSUM / CombMNZ normalizados** | Sigue necesitando normalizar scores (min-max por query es inestable con pocos resultados). RRF evita la normalización por completo. |
| **Solo vectorial** | Pierde exactos: siglas, nombres propios, códigos, IDs. En un vault técnico eso es una fracción grande de las queries reales. |
| **Solo léxico** | Pierde recall semántico (sinónimos, paráfrasis entre idiomas). |
| **Reranker cross-encoder** (p. ej. `bge-reranker`) | Mejor calidad *end-stage*, pero añade un modelo extra, latencia por par (query, doc) y peso. Se pospone como trabajo futuro **por encima** del RRF, no en su lugar. |

## Consecuencias

**Positivas**
- Fusión **sin calibrar escalas**: robusta ante cambios de corpus/idioma sin re-tunear.
- **Degradación elegante** a léxico: la app funciona en frío y sin embebedor (local-first real).
- Barato: el coste extra es un embedding de query, mitigado por caché LRU (128) y un daemon que
  mantiene modelo+índice calientes (`vector-index.mjs`).

**Negativas / riesgos asumidos (documentados, no ocultados)**
- La clave de dedup `kiId | text[:80]` puede **fusionar dos fragmentos distintos del mismo KI**
  que compartan los primeros 80 caracteres. Es raro (el chunking canónico compartido con solape
  reduce la colisión) y el efecto es benigno (une casi-duplicados), pero es una heurística, no una
  identidad. Mitigación futura: hash de contenido del fragmento.
- **`k0=60` es el valor canónico de la literatura, no ajustado a este corpus.** Es un parámetro
  a validar con un harness de evaluación de retrieval (nDCG/rec@k) — tarea abierta.
- **Sin reranker aún**: la calidad *top-1* es la del RRF, no la de un cross-encoder.

## Validación

- Fusión y degradación implementadas y en producción (`orchestrator.prepare`).
- Invariante que hace que el RRF **pueda** fusionar (chunking canónico compartido entre ambas
  ramas) fijado en `lib/rag/chunk.mjs` + `test/chunk.test.mjs` — antes las firmas de dedup nunca
  coincidían porque cada rama troceaba distinto (ver tabla de auditorías en el README).
- Pendiente: harness de evaluación con un set de queries etiquetadas para tunear `k0` y decidir
  si el reranker aporta lo suficiente para justificar su coste.
