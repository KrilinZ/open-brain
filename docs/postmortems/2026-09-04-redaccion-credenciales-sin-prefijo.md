# Postmortem — Credenciales del vault sin prefijo podían llegar al LLM remoto

- **Fecha del arreglo:** 2026-09-04 · **Commit:** [`a6990d1`](../../lib/rag/sensitivity.mjs)
- **Detectado por:** auditoría adversarial propia (2026-08-09), Hallazgo #1
- **Severidad:** Alta (exfiltración potencial de secretos) · **Impacto real:** ninguno conocido
- **Clasificación:** casi-incidente (*near-miss*) — detectado y corregido antes de cualquier fuga
- **Blameless:** sí. El objetivo es el sistema y el proceso, no la persona.

## Resumen

La minimización de contexto de Open Brain **redacta los secretos antes de enviar el prompt a la
nube** (`redactSecrets` en [`lib/rag/sensitivity.mjs`](../../lib/rag/sensitivity.mjs)). La versión
previa solo cubría **claves con prefijo de proveedor** (`sk-or-v1-`, `sk-ant-`, `GOCSPX-`, JWT,
SendGrid, AWS `AKIA…`). Pero el vault real guarda credenciales **sin prefijo**: la API key de
ActiveCampaign, la `ENCRYPTION_KEY` Fernet del backend, 26 passwords etiquetados. Ante una pregunta
del usuario cuya recuperación tocara uno de esos KIs, el secreto **pasaba íntegro** por la redacción
y viajaba al modelo de OpenRouter dentro del contexto fundamentado.

No es un `.env` que se olvidó fuera del repo: es la **superficie de expansión de contexto** del
propio RAG la que podía sacar el secreto en 1 salto. Esa es la parte no evidente.

## Impacto

- **Potencial:** cualquier credencial del vault sin prefijo de proveedor, incluida en el contexto
  de una respuesta, habría salido a un tercero (OpenRouter + el proveedor del modelo elegido).
- **Real:** ninguno conocido. Detectado en auditoría antes de que se reportara fuga alguna; el
  camino requiere que el retrieval seleccione justo ese fragmento.
- **Alcance:** solo con `redactOutbound` activo (el valor por defecto). Con *solo-local* no hay salida.

## Línea de tiempo

- **2026-08-09** — Auditoría adversarial de la rama grafo/enrich. El Hallazgo #1 identifica que
  `redactSecrets` es un *allowlist de prefijos*, no un detector de credenciales, y enumera los
  secretos del vault que se colarían.
- **2026-09-04** — Se añaden patrones de credencial-etiquetada y una batería de regresión; el fix
  entra en `a6990d1` dentro del endurecimiento del portfolio.

## Causa raíz (5 porqués)

1. *¿Por qué salía el secreto?* Porque `redactSecrets` no lo casaba.
2. *¿Por qué no lo casaba?* Porque los patrones eran una lista de **prefijos de proveedor**.
3. *¿Por qué solo prefijos?* Porque se diseñó pensando en *claves de API de servicios*, no en
   *secretos arbitrarios del usuario* (passwords, claves de cifrado, cadenas `user:pass@host`).
4. *¿Por qué ese modelo mental?* Porque el riesgo se pensó como "no commitear claves", no como
   "el RAG puede exfiltrar cualquier cosa que indexe".
5. *Causa raíz:* la redacción era un **allowlist** (fail-open: lo que no reconozco, lo dejo pasar)
   cuando la propiedad de seguridad exige lo contrario — **ante la duda, no enviar**.

## Arreglo

Patrones de **etiqueta + valor** que exigen que el *valor* parezca token (sin espacios, con
dígito/símbolo) para redactar sin comerse prosa normal:

- `password/contraseña/pwd: <valor-token>`
- `API Key: \`<valor>\``, `ENCRYPTION_KEY: <valor>`
- `sshpass -p '<valor>'`
- bloques PEM `-----BEGIN … PRIVATE KEY----- … -----END-----`
- cadenas de conexión `user:pass@IP`

Con **test de regresión** ([`test/sensitivity.test.mjs`](../../test/sensitivity.test.mjs)) que
verifica dos invariantes: (a) los secretos etiquetados se redactan, y (b) **cero falsos positivos**
sobre prosa (`"la clave está en la retención"`, `"Header \`x-api-key\`"` no se tocan).

## Qué salió bien / mal

- **Bien:** la auditoría adversarial encontró el hueco antes que un atacante; el fix llegó con un
  test que lo fija, no como parche suelto.
- **Mal:** el modelo de amenaza inicial de la redacción era demasiado estrecho (servicios, no
  usuario). Un allowlist para una propiedad de seguridad es fail-open por defecto.

## Acciones

- [x] Redacción de credenciales sin prefijo — `a6990d1`.
- [x] Test de regresión con aserción de cero falsos positivos — `test/sensitivity.test.mjs`.
- [x] Principio adoptado: **para seguridad, fail-closed** (ante la duda, no enviar / no ejecutar).
- [ ] Barrido periódico del vault contra los patrones para detectar formatos de secreto nuevos.
- [ ] Documentar en Ajustes que *solo-local* es la garantía dura de no-salida.
