# Agent Ledger: contexto, decisiones y forma de trabajo

Documento migrado de Linear (proyecto Agent Ledger) a GitHub el 2026-11-28. El contenido está al día al 2026-11-26, salvo la forma de trabajo, que ya usa GitHub Issues en lugar de Linear. Junta lo que estaba repartido entre los ítems de Orca (18, 27, 36 y 41) y los chats del bot, para que el proyecto se pueda retomar desde acá sin leer esas conversaciones.

Los tickets viven en [GitHub Issues](https://github.com/facundoPri/agent-ledger/issues). El mapa de los IDs viejos de Linear (`FAC-NNN`) a los números de GitHub está en [docs/linear-migration.md](../linear-migration.md).

## Para qué existe

Responder con datos locales, sin mandar nada afuera, preguntas como:

1. ¿Qué skills uso y cuáles solo ocupan contexto?
2. ¿Dónde se rompe la caché?
3. ¿Cuánto cuesta cada ticket?
4. ¿Cuánto cuesta orquestar (bots y coordinador) contra lo que gastan los workers? Lo responde #59.
5. ¿Qué agrega cada turno al contexto y cuánto se paga por eso?
6. Tokens, costo y ventanas del plan (Claude, Codex y Gemini).
7. ¿Qué es lo que más se desperdicia?

Y, desde el diagnóstico del 25/11, también preguntas sobre el proceso: dónde se traban los tickets, qué esperas sobre el dueño no se avisaron, cómo se comparan los proyectos y si los workers siguen el camino esperado.

## Qué hay hoy (main)

**CLI** (`agent-ledger ...`):

| Área | Comandos y vistas | PRs (números de PR, no de issue) |
| -- | -- | -- |
| Claude: hilos, requests y precios | `summary` | #5 |
| Cortes de caché | Cache Break Autopsy | #6 |
| Adiciones al contexto y precios por banda, tools | `tools`, Context Amplification | #7 |
| Skills: ROI y peso muerto | Skill ROI | #8 |
| Caché SQLite y sync incremental | `sync` | #9 |
| Lo que más se desperdicia, `--since`/`--until` | Top Waste Drivers | #10 |
| Costo por ticket | `work`, Ticket Unit Economics | #13 |
| Spec lint (P1) | `spec lint`, `spec clauses` | #14 |
| Journal de Orca (dispatches, ítems y mensajes) |  | #3, #15 |
| Línea de tiempo de Claude (P3) |  | #16 |
| Visor de sesiones (P4) | `sessions`, `session <id>` | #22 |
| Lo que te espera ahora (P5) | `waits --now`, y "N esperándote" en la barra | #23 |
| Codex con ventanas exactas (P7) |  | #25 |
| Gemini/Antigravity (P8) |  | #24 |
| PRs de GitHub (P9) | `sync --github`, `prs` | #17 |
| Ventanas del plan y tope mensual | `windows`, `budget`, `budget set <usd>` | #28 |

**Plugin de Orca:** las pestañas Summary, Cache Break Autopsy, Context Amplification, Skill ROI, Top Waste Drivers (la que abre por defecto), Ticket Unit Economics y **Plan**. La barra de estado muestra el gasto, los ítems que te esperan y la ventana más urgente. Tiene filtro por workspace, paginado y export JSON (#11, #29).

**Pestaña Plan** (#29): burndown de la ventana de 5 h y de la semanal de Claude. La semanal tiene dos proyecciones, una con el ritmo de las últimas 24 h y otra con el promedio de la ventana, y muestra las ventanas de 5 h como bandas. Hay un burndown de costo contra un tope mensual. Todos los gráficos tienen tooltip con mouse y teclado.

**Fuentes de datos:** los transcripts de Claude Code, Codex y Gemini, el journal propio (append-only) con datos de Orca, la API de GitHub para los repos de `~/.agent-ledger/config.json` y, para las ventanas de Claude, el statusline, `cachedUsageUtilization` de `~/.claude.json` y la API OAuth de uso (opcional). Entre una lectura y la siguiente, el % se estima con el costo local y una tasa que se calibra sola, y se marca como estimado. CodexBar dejó de leerse (#146) y su import se quitó el 2026-12-09.

## Documentación en el repo

* `docs/architecture/001-design.md`: el diseño. Las secciones se citan como "design 5.9".
* `docs/architecture/001-roadmap.md`: el roadmap original, PR 1 a 13, y las **reglas para todo PR**.
* `docs/architecture/001-arena-process.md`: la arena de arquitectura entre Opus y Fable.
* `docs/process/001-diagnosis.md`: el diagnóstico del proceso con AI del 25/11.
* `docs/process/002-research.md`: herramientas e ideas de afuera, citadas por nombre (`wait-taxonomy`, etc.).
* `docs/process/003-tools-plan.md`: el plan P1 a P15, con el alcance, los tests y el chequeo real de cada paso. **Es la fuente de verdad de los tickets de este proyecto.**
* `docs/process/004-day-analysis-2026-11-25.md`: el análisis completo del día. Hay un reporte publicado como artifact privado y notas en Obsidian (`Proyectos/AI Workflow/2026-11-25 Análisis del día/`).
* `docs/linear-migration.md`: el mapa de los IDs de Linear a los issues de GitHub.
* `GLOSSARY.md` y `CODING_STANDARDS.md`.

## Reglas técnicas (resumen del roadmap)

1. El dominio va primero: tipos en `src/domain.ts` con los nombres de `GLOSSARY.md`.
2. Los adapters quedan en el borde y el motor (`src/engine/*`) es puro, sin `node:*`, SQLite ni tipos de Orca. Hay un lint de pureza que lo controla.
3. Solo módulos nativos de Node: nada de dependencias npm en runtime.
4. Los tests del motor van en `test/` con `node --test`. Los del plugin van en `src/plugin/*.test.ts` con `orca plugin test src`.
5. **Nunca se guarda contenido**, solo largos, conteos, nombres e ids. Cada adapter nuevo trae un test centinela `SENTINEL-PRIVATE`. Una excepción, decidida por el dueño el 2026-12-03 (#204): el cajón de una llamada muestra el texto de sus argumentos y de su resultado, leído del transcript local solo cuando se pide ("Show text"), en una respuesta que no se guarda en ningún lado (ni caché, ni snapshot, ni journal, ni logs). Se muestra, no se guarda. Ningún dato privado entra al repo, y hay un pre-commit de privacidad.
6. Cada número lleva `basis: exact | allocated | estimated`. Un precio que falta es `null`, nunca 0.
7. Cada PR trae un chequeo real contra datos reales, con ±10%. En el PR se pega solo `--summary`.
8. El gate del plugin es CI en Node 24 más `orca plugin dev` en vivo, porque `orca plugin test` corre en el Node del sistema.

## Forma de trabajo (decisiones del dueño)

* **Implementación:** con poteto-mode (la skill del repo, no ponytail), un PR por ticket y el ticket en GitHub Issues. El label `status:in-progress` al empezar y `status:in-review` con el PR abierto. `Fixes #N` en el PR cierra el issue al mergear (ver `AGENTS.md`).
* **Modelos:** Sonnet implementa casi todo y Opus lo complejo (P10, P13 y P15). En UI y gráficos, Fable es advisor de diseño, Opus implementa y Sonnet hace QA. Opus y Fable van en effort medium y Sonnet en high.
* **Review:** sin CodeRabbit, que se dio de baja el 25/11. Es la fase de review y corrección de poteto-mode con Claude: Opus en la 1ª ronda, Sonnet en las siguientes y Opus siempre que haya concurrencia u orden. GPT/Codex no se usa salvo que el dueño avise que volvió la cuota.
* **Merges:** el dueño aprueba cada uno. En agent-ledger, el bot puede mergear lo que está listo cuando el dueño se lo dice. Los PRs de retro y de entorno los mergea el bot cuando están en verde. El estilo es squash. Si un stack queda en conflicto después del squash, se actualiza con un merge de main, sin force-push.
* **Retro:** una retro y reflect por tanda, no por PR.
* **Spec lint:** en modo aviso durante dos semanas desde el 25/11. Después, con los datos de P15, se decide si bloquea.
* **Paralelismo:** puede haber más de 4 workers. El límite real es cuántas suites de tests corren a la vez en la Mac.

## Historia corta

* **24 y 25/11:** una arena de arquitectura entre Opus y Fable. Gemini 4 Neon implementó el roadmap PR 1 a 9. Neon se quedó sin cuota por unos 6 días y el dueño unificó todo con Sonnet en un solo frente.
* **25/11:** el diagnóstico del proceso (#12) y el plan P1 a P15. Ese día entraron P1 a P5, P7 a P9 y el roadmap PR 10. Los follow-ups quedaron en #56.
* **26/11:** el análisis completo del día (#27) y el burndown del plan de Claude (#57, #28 y #29), que cubre el roadmap PR 12. El roadmap PR 13 (Codex) ya estaba cubierto por P7.
* **Pendiente** (en pausa por decisión del dueño): #59 (PR 11), #60 (P10, la base) y después P11 a P15 y P6, más #58, #67 (retro) y #56.

## Orden sugerido para retomar

1. En paralelo: #59 (PR 11), #60 (P10, con Opus) y #67 (retro) junto con #58.
2. Cuando entre P10: #61 (P11), #62 (P12) y #65 (P14, cerrado como reemplazado por las pantallas v2), en paralelo.
3. Después #64 (P13) y por último #66 (P15).
4. #63 (P6) en cualquier momento.

## Decisiones abiertas del plan

1. Quién implementa: **decidido** (ver forma de trabajo).
2. Texto de los mensajes en el export HTML: se recomienda que no. Está en #63.
3. Adapter de GitHub: **decidido**, encendido para los tres repos en `config.json`.
4. Hooks: se recomienda que no por ahora. Está en #68.
5. Dónde viven el camino esperado y las cláusulas: se recomienda en el repo. Está en #66.
6. Si spec lint bloquea o avisa: avisa por ahora y se revisa con P15. Está en #66.
7. Umbrales: Stall a los 15 min, idle hasta 3 h, nocturno desde 3 h y la zona horaria del sistema. Está en #60.
