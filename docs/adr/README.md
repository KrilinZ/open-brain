# Architecture Decision Records (ADR)

Decisiones de arquitectura con su **contexto, alternativas y consecuencias** — para que
cualquiera (incluido mi yo futuro) entienda *por qué* algo es como es, no solo *qué* es.

Formato ligero inspirado en [MADR](https://adr.github.io/madr/). Una decisión = un fichero.
Los ADR son **inmutables**: si una decisión cambia, se escribe un ADR nuevo que *supersede* al
anterior (y se marca aquí), no se reescribe el viejo.

| # | Decisión | Estado |
|---|---|---|
| [0001](0001-recuperacion-hibrida-rrf.md) | Recuperación híbrida (BM25 + vectorial) fusionada con RRF | Aceptada |

> Próximos candidatos: embeddings 100 % locales vs API remota · índice JSON+cosine vs sqlite-vec ·
> daemon escritor-único del índice vectorial.
