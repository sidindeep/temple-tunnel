# Architecture Migrations

Use this file for durable history of major architecture rewrites, platform
moves, framework replacements, storage changes, service splits, routing changes,
and other changes that alter how the project is organized.

Do not use this file for ordinary feature tasks or chat handoffs. Keep current
feature behavior in feature specs and current chat state in `tools/summary/`.

## 0.15.0 — Windows GUI и служба, 2026-10-16

Status: implemented; SCM installation and live VPN verification pending.

Решение пользователя: две самостоятельные части приложения; внутренние процессы
допустимы. Сетевой runtime перенесён из `src/main.js` в `src/runtime.js` и
исполняется Windows-службой. GUI обращается к службе через защищённый локальный
RPC; закрытие GUI не завершает VPN. Существующие алгоритмы подключения,
проверки доступности, отмены и WFP сохранены у одного владельца runtime.

Новый native host владеет SCM, каналом и Job Object, не дублируя VPN-политику.
Платформенный адаптер предоставляет DPAPI и lifecycle Node-runtime. Диалоги и
пользовательские файлы остаются у GUI. Машинное хранилище отделено от старого
пользовательского; перенос требует подтверждения в продукте и сохраняет оригинал.

Контракт и ограничения: [windows-service.md](specs/windows-service.md).
Эксплуатация: [docs/windows-service.md](../../docs/windows-service.md).
Живая установка в SCM и сетевые проверки учитываются отдельно от тестов host.
Проверено: 241 автоматический тест, headless runtime из собранного app.asar,
сборка NSIS и уровни прав EXE. Установщик: `artifacts/windows/Temple-Tunnel-Setup-0.15.0.exe`.

### Исправление 0.15.1

На установленной машине обнаружена остановленная служба и дополнительная
ошибка клиента: ServiceController.ServiceHandle требовал SERVICE_ALL_ACCESS.
Клиент теперь открывает SCM с CONNECT и службу с QUERY_STATUS, сохраняя сверку
PID канала. Остановка, отсутствие службы и отказ доступа отображаются отдельно.
Явная кнопка запуска вызывает UAC только для native helper из Program Files.
Инсталляция ждёт ответа runtime, а не одного SCM Running.


## Entry Template

### YYYY-MM-DD: TODO migration title

Status: proposed | in progress | complete | rolled back

Previous architecture:

- TODO

New architecture:

- TODO

Reason:

- TODO

Behavior that must remain unchanged:

- TODO

Affected specifications:

- TODO

Current implementation map:

- TODO

Data, compatibility, and rollback notes:

- TODO

Verification:

- TODO

Open questions:

- TODO
