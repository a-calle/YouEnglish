# Servidor de YouEnglish

Prepara un vídeo de YouTube para la app: lee los subtítulos en inglés y pide a Gemini las traducciones, las fichas de palabras, las pausas de aprendizaje y el quiz.

- Código: `worker.js` (Cloudflare Worker).
- Configuración: `wrangler.toml`.
- Secreto necesario: `GEMINI_API_KEY`. Se guarda en Cloudflare (Settings → Variables and Secrets), nunca en este repositorio.
- Comprobación: abrir `/api/health` en la dirección del Worker; debe responder `"key": true`.
