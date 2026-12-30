# Tool Catalog — каталог инструментов BB (личный плагин)

Общий каталог инструментов для всех тредов, проектов и машин BB: поиск по
назначению, карточка и документация источника, вызов на машине-владельце
(секреты остаются там), Code Mode, проверка доступа при выдаче и при вызове,
вкладка «Инструменты».

- Команды: `bb tools search | describe | docs | call | run | sources | refresh`,
  администрирование `share | grant | revoke | strict | read-tools`.
- Инструменты агента: `tool_search`, `tool_describe`, `tool_call`, `tool_run`.
- Источники: `.mcp.json`, `.codex/config.toml`, `.bb/tool-sources.json`
  (типы `mcp`, `cli`), индекс плагинов BB.

Документация: [docs/operations.md](docs/operations.md) (устройство, состояние,
откат), [docs/architecture.md](docs/architecture.md) (архитектурное решение),
навык [skills/tool-catalog](skills/tool-catalog/SKILL.md).

Установка и восстановление:

    git clone https://github.com/ainurminibaev/bb-tool-catalog.git /srv/projects/bb-tool-catalog
    cd /srv/projects/bb-tool-catalog && npm ci && bb plugin build . && bb plugin install . --yes

Проверки: `npm test`. Откат: `bb plugin disable tool-catalog`.

Не входит в Mission Control Kit.

Лицензия: [MIT](LICENSE).
