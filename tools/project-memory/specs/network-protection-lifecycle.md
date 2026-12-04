# Network protection lifecycle

Last verified: 2026-10-14 (source and automated checks; live coexistence pending).

## Владение туннелем в настольной сборке

`src/main.js` связывает команды Electron IPC и события питания с
`createTunnelController` из `src/tunnel-controller.js`. Контроллер владеет
процессами sing-box и Xray, конфигурацией действующего туннеля, пулом серверов,
операциями подключения и восстановления, таймерами проверок и адаптером WFP.
IPC получает статус и диагностику через методы контроллера.

Действующие настройки передаются контроллеру при загрузке (`useState`).
Electron сохраняет изменения и выводит состояние, журнал и уведомления через
переданные контроллеру функции. Этот контракт действует внутри процесса
Electron до переноса привилегированных операций в службу Windows.

Проверка на Windows после выделения контроллера: ручная смена внутри пула
и автоматическое переключение после тестового сигнала о сбое сохранили
адаптер TUN и все 16 идентификаторов фильтров WFP. После отключения
Kill Switch режима «На сессию» снял фильтры. В проверенной подписке оба
профиля вошли в пул, выход за его пределы покрыт lifecycle-тестами.

## Контракт тестовой службы Windows

- `src/windows-service/ServiceHost.cs` принимает запуск от SCM и владеет
  фоновым Node.js-процессом и его деревом через Windows Job Object.
  Рабочий процесс вызывает тот же `createTunnelController`. Профили
  передаются при подключении и хранятся в памяти службы на время сессии.
- Тестовая установка размещает хост, Node.js, ядра, исходники и рабочий
  каталог в защищённом каталоге Program Files с доступом SYSTEM и
  администраторов. Обычный клиент вызывает копию интерфейса `request` от
  своего имени. Будущий установщик должен сохранить защищённое размещение
  и запретить обычным пользователям запуск служебной копии Node.js.
- Локальный именованный канал запрещает удалённых клиентов, ACL привязан к
  SID выбранного пользователя, а хост сравнивает SID токена клиента. Клиент
  сверяет PID сервера канала с PID запущенной службы из SCM до передачи
  данных. Один запрос в UTF-8 ограничен 128 КиБ.
- Версия 1 принимает команды жизненного цикла, параметры маршрутизации,
  запросы журнала, телеметрии и диагностики. Служба выделяет разрешённые
  поля профиля и сетевые поля XHTTP `extra`, включая настройки загрузки.
  IPC не принимает произвольные команды, пути к ядрам или локальным TLS
  файлам. Kill Switch поддерживает `off`, `session` и `always`.
  Для `always` состояние WFP сохраняется после отключения туннеля,
  а DPAPI сохраняет политику без активной сессии. При чужом или неизвестном
  состоянии WFP служба блокирует команды изменения.
- Явный аргумент `--windows-service` включает тестовую интеграцию штатного
  Electron IPC с клиентом службы. Клиент читает состояние при открытии и
  затем периодически. Закрытие окна прекращает только опрос состояния.
  Команды подключения, смены сервера и отключения идут через службу.
  Локальный контроллер в этом режиме не запускает ядра и не управляет WFP.
  Редакторы подписок и сетевых правил используют тот же профиль Electron и
  сериализуют изменения с командами туннеля. Служба применяет изменения
  в работающей сессии, перезапуская ядра при изменении маршрутизации или
  пула. Пул включает до 32 профилей с выбранным сервером. При ручном
  выборе вне пула клиент передаёт проверяемый профиль выбранного сервера.
  Сводка журнала содержит агрегированные события. По отдельной команде
  подробный журнал службы экспортируется через авторизованный IPC порциями
  до 48 КиБ исходных данных. Хранилище службы использует формат журнала
  клиента, а ключ защищён Windows DPAPI под учётной записью службы.
  Проверка Electron с отдельным профилем и имитацией службы на Windows
  сохраняет русскоязычные записи в текстовый файл. При запуске того же
  теста из ограниченной среды на этом ПК дочерний графический процесс
  Chromium завершался с `0xc0000135`, после чего `electron.exe` завершался
  с `0x80000003`. Проверка вне ограниченной среды прошла с включённой
  изоляцией renderer.
  Скорость и страна Google используют временный прокси службы на loopback
  с отдельными учётными данными на каждый запуск. Фоновое обновление
  подписки обновляет резервные серверы без перезапуска ядра, если
  параметры выбранного сервера сохранились. Списки маршрутизации
  валидируются служебным ядром и хранятся в защищённом кэше. Хост SCM
  передаёт события сна и пробуждения контроллеру по каналу рабочего
  процесса. Preview использует отдельный подписанный канал приложения.
  Перед запуском установщика окно выполняет read-only проверку TUN и WFP
  через службу и отклоняет обновление при активной или неизвестной защите.
  Установщик сам управляет жизненным циклом своей службы.
  Пакет Service Preview включает этот режим автоматически через
  `resources/bin/service-install.json`.
- На Windows 10 временная служба приняла команды от обычного процесса.
  Проверка с двумя локальными TCP/VLESS-узлами получила разные HTTPS-ответы
  через один и тот же TUN до и после смены. Clash API подтвердил маршрут
  VPN, WFP оставался активным и снялся по команде отключения. BrowBox
  оставался подключён. Клиент отклонил тестовый канал без соответствующей
  службы SCM до отправки запроса.
- Xray/XHTTP проверен через локальные узлы с DNS-over-HTTPS. В исходном
  стенде в обоих режимах проходило TLS-рукопожатие, но sing-box отклонял
  сертификат DoH. После добавления настоящего DoH-ответа и доверия к
  сертификату только в тестовой копии защищённая проверка прошла в обоих
  режимах. Горячая смена сохранила TUN и перевела HTTPS на второй узел.
  Штатное окно без повышения прав после открытия показало действующее
  соединение, а команда отключения сняла WFP.

### Восстановление тестовой службы

- При падении ядра контроллер использует существующий цикл восстановления
  сети. Повторный запуск сохраняет политику Kill Switch на всём переходе.
  Для ручного выбора восстанавливается выбранный профиль.
- Перед запуском контроллера служба сохраняет нормализованный запрос
  подключения через DPAPI текущей учётной записи службы. Контрольная запись
  обновляется при подтверждении активного сервера. Явное отключение удаляет
  запись перед снятием фильтров. Служебный канал отличает штатную остановку
  SCM от обрыва процесса.
- `TempleGuard 3` принимает `status-owned`, `apply-owned` и
  `clear-owned` с идентификатором владельца. Идентификатор сохраняется в
  метаданных фильтров WFP. Чтение и замена фильтров проверяют владельца,
  замена и снятие проходят в одной транзакции. Нетегированные команды
  помощника версии 3 не снимают помеченные фильтры. Тестовая сборка службы
  использует новый помощник из `artifacts/windows-service`.
- При запуске после аварии служба сверяет владельца и расшифровывает запись.
  Ошибка чтения оставляет свои фильтры действующими. Интерфейс показывает
  причину и предоставляет явное отключение для принадлежащей службе
  блокировки. Установка должна настроить автоматический перезапуск службы в
  SCM и исключить одновременное управление фильтрами прежней сборкой.
- Перезапуск SCM и восстановление DPAPI проверены реальной временной
  службой с имитацией ядра и WFP. Повреждённая запись и падения sing-box и
  Xray проверены автоматическими тестами. Живой пакетный прогон остановился
  на предварительной проверке из-за состояния сетевых адаптеров Windows.

### Установщик Service Preview

- `build/service-preview.cjs` описывает отдельный NSIS-пакет x64. У Preview
  собственные идентификатор приложения, профиль, исполняемый файл и имя
  службы. Стандартная конфигурация сборки остаётся в `package.json`.
- `build/manage-service.ps1` регистрирует службу в выделенном каталоге
  Program Files, назначает SID пользователя рабочего стола и настраивает
  перезапуск через SCM. Файлы службы, Node.js и ядра доступны для запуска
  SYSTEM и администраторам. Окно и клиент IPC доступны обычному пользователю.
- Обновление Preview запускает удаление предыдущей версии до замены файлов.
  Удаление проверяет путь зарегистрированной службы, останавливает её,
  сверяет владельца WFP и снимает свои фильтры. Профиль пользователя живёт
  отдельно от каталога установки.
- NSIS-пакет и манифесты собраны и проверены без установки на текущем ПК.
  Установка, обновление поверх установленного Preview и удаление требуют
  живого прогона в выделенной Windows.
- На Windows чистый профиль проверен через фактические IPC-обработчики окна
  Electron с имитацией службы. Импорт VLESS, сохранение режима, DNS-политики
  и исключений, подключение и повторное открытие работают без вызова
  локального контроллера. Повреждённые настройки отдельного профиля успешно
  восстановлены из резервной копии через штатный IPC. Сервисное подключение включает выбранный и до
  31 другого совместимого профиля. Неподдерживаемые профили остаются в
  подписке и исключаются из запроса службе.

### Обновление обычного клиента с режимом службы

- Обычная сборка `0.14.17` сохраняет app ID, имя приложения и профиль
  пользователя. Служба регистрируется после выбора пользователя. Её SCM-имя
  и каталог Program Files отличаются от отдельной редакции Preview.
- Установщик готовит защищённый каталог, извлекает туда встроенные файлы и
  записывает маркер с SID владельца после запуска службы. Окно выбирает
  сервисный контроллер при совпадении SID текущего пользователя.
- При возврате в обычный режим установщик снимает свою службу и её WFP.
  Профиль приложения остаётся общим для обоих режимов.
- Служба запускает Windows PowerShell по полному системному пути. При
  ограниченном PATH поиск по имени завершался `ENOENT`, пропуская чтение
  DNS, физического интерфейса и параметров IPv6. После ошибки без активного
  восстановления окно сохраняет новый выбор сервера для следующего
  подключения и не подменяет его сервером неудачной попытки при опросе.
- Команда подключения с `defer` подтверждает приём до завершения сетевой
  проверки. Пока она выполняется, IPC принимает отключение. Служба отменяет
  запуск, очищает сохранённую попытку с учётом режима Kill Switch и завершает
  очистку перед следующим подключением. Окно чаще опрашивает состояние во
  время перехода и показывает результат фактической проверки DNS и HTTPS.

### Права GUI и диагностика запуска службы

- В интегрированной сборке Electron запускается с `asInvoker`. Если режим
  службы выключен, до инициализации туннеля обычный клиент запрашивает права
  администратора. Service Preview и активный интегрированный режим работают
  без повышения прав окна. Владелец и ограничения именованного канала сохраняются.
- При недоступности RPC клиент читает состояние SCM через
  `SERVICE_QUERY_STATUS`. Только остановленная служба предлагает запуск.
  Запуск вызывает системный `sc.exe` со штатным UAC для фиксированного имени
  службы. Отмена сохраняет состояние. Успешный запуск проверяется через RPC.
- SCM сообщает Running после того, как runtime завершил инициализацию и
  native host создал локальный канал. Установщик публикует маркер режима
  службы после Running. При сбое он показывает этап, коды HRESULT и Win32
  и доступные числовые коды SCM. Вспомогательные команды `sc.exe`
  проверяются по коду завершения без декодирования вывода.
- Проверки контракта: `test/desktop-service-session.test.js`,
  `test/integrated-service.test.js` и `test/renderer-navigation.test.js`.

## Leak Test

- По запросу пользователя при активном VPN клиент сравнивает обычные запросы
  Windows с контрольными запросами через локальные входы проверки VPN. IPv4
  и IPv6 проверяются отдельно через HTTPS к Cloudflare, системный DNS —
  по TXT-записи Akamai. IP и DNS-адреса показываются локально.
- Ожидаемые IP-маршруты определяет предпросмотр активной конфигурации для
  `curl.exe`. DNS сравнивается с прокси-резолвером с учётом политики DNS.
  Разные адреса требуют интерпретации, поскольку выходы VPN и резолвера могут
  меняться. Отсутствие ответа само по себе не подтверждает блокировку.
- Смена подключения отменяет проверку. Результат ограничен служебными
  запросами и не покрывает собственный DNS браузера или других приложений.

## Пакетная проверка Kill Switch

- 2026-12-01: пакетная проверка отложена по решению пользователя и выведена
  из текущего релиза. Дата возобновления не назначена.
- Предварительная проверка с правами администратора прошла:
  `network-guard.exe validate full -` вернул код 0 и откатил транзакцию,
  исходное состояние WFP — `off`. Также прошли 79 целевых автотестов.
- IPv4, IPv6 и DNS на реальных пакетах ещё не проверены. При возобновлении
  запустить изолированный Windows-прогон, начав с GitHub Actions. Пакетный
  сценарий описан в [руководстве](../../AGENT_RUNBOOK.md#kill-switch-packet-check).

## Server switching diagnostics

- An explicit manual connection or server switch attempts the chosen profile
  regardless of latency measurements. Use the existing selector for a
  prepared profile and start a fresh tunnel otherwise. Verify protected
  connectivity on the actual exit.
- A manual switch is accepted during reconnecting and cancels pending recovery
  for the previous target. When a switch fails, the controller retains or
  restores the previous confirmed server after checking the protected exit.
  The desktop shows a warning and stores the server that actually remains active.
- After a confirmed outage with an existing manual tunnel, retry the same
  protected exit immediately. Run one check at a time. After three consecutive
  failures faster than one second, wait one second before each further fast
  retry. A slower failure resets the count. Changing the server, disconnecting,
  or shutting down cancels any queued or in-flight manual recovery check.
- If neither server works, or a fresh manual connection fails, use normal
  manual cleanup and keep the requested target selected for retry. Release
  session-only WFP protection and retain permanent protection. In Windows
  service mode, clear the active recovery record.

- The manual server-selection handler and automatic failover scheduler start
  separate numbered traces in the existing sanitized journal. The clock is
  monotonic per attempt. Automatic elapsed time starts at detected failure.
- After a confirmed outage, automatic failover starts the first reserve with
  no added delay. After three consecutive switching attempts that fail in
  less than one second each, wait one second before the next attempt. An
  attempt that takes at least one second breaks the fast-failure streak.
- The trace distinguishes the WFP step, selector response, verified protected
  connectivity, and completion. An unavailable selector can lead to a full
  reconnect to the same target.
- TUN names and the locally known WFP state are diagnostic context. A Windows
  snapshot is needed to verify adapter identity and filter replacement. The
  trace reads existing state without issuing additional WFP or exit-IP queries.
- Hot switching to a different prepared server can keep the existing filters
  when the current TUN and complete effective WFP command match a successful
  application in this process and the native helper confirms protection is
  active. The guard checks and applies in one queue shared with inspect and
  clear. A new TUN, changed policy, or unconfirmed state uses normal apply.
- On the bundled sing-box 1.13.20, changing the selector can leave established
  inbound connections attached to a member even with
  `interrupt_exist_connections` enabled. After selector acknowledgement, read
  its authenticated local connection snapshot and close only IDs whose chain
  uses the selector and an old member. Apply the same cleanup after rollback.
  Leave direct routes and the selected member's connections untouched. Bound
  the cleanup time and report failures without restarting a healthy tunnel.
- Editing a site exception changes the pool key and rebuilds the core with the
  new rules. The rebuild closes the old core's sockets, so the first relevant
  new connection is classified using the applied rule and available domain
  metadata. Direct sockets handled by the old core can also close during this
  rebuild.
- Windows baseline procedure: [Agent Runbook](../../AGENT_RUNBOOK.md#server-switching-baseline-on-windows).

## Invariants

- A healthy running tunnel keeps the WFP permission for its exact active TUN
  interface until that tunnel is replaced or stopped.
- Changing only automatic/manual server selection does not rebuild the tunnel
  or replace WFP filters.
- `session` protection is active while connecting, connected, recovering, or
  failed after an attempted protected connection. A normal manual disconnect or
  normal application exit clears it, including when encrypted logging is unavailable.
- `always` protection remains active after disconnect and normal exit. Changing
  `always` to `session` while disconnected clears the persistent filters.
- A manual disconnect supersedes reconnection started by a core update, a
  delayed settings or subscription save, and delayed application/routing edits.
  A late continuation cannot reconnect the VPN after that command.
- Deleting the final active subscription is an intentional disconnect: it
  clears `session` protection and retains `always` protection. A cleanup error
  is reported without claiming the firewall was cleared.
- Application routing and WFP use the exact executable path when the user chose
  an EXE file or a running process whose path Windows can resolve. The process
  picker verifies PID and name again when selected, including service EXE paths.
  Name-only matching remains available only without Kill switch. On startup,
  active name-only entries are upgraded to exact paths when the process is
  running and Windows exposes its executable or service command.
  Two executables with the same filename but different paths remain distinct.

## Исправление совместной работы VPN — 2026-10-14

Карта механизма до изменения: включение другого VPN → Windows добавляет
интерфейс/маршруты/DNS → `main.js:pollNetwork` без проверки останавливает TUN;
владелец восстановления — `main.js`, проверка — lifecycle-тесты сохранения
здорового ядра и отмены устаревшей проверки. Исключение EXE → правила
`singbox.js:buildConfig` применяются после IPv6/DNS и не влияют на WFP
`strict_route`; владелец порядка и политики TUN — builder, проверка —
регрессии правил и настоящий bundled `check`/запуск без TUN.
Выход ядра → общая auto-detect привязка может выбрать другой VPN;
владелец снимка физического выхода — `windows-dns.js`, потребители — builder,
пул и Xray; проверки — синтетические адаптеры, конфигурации и startup harness.

Граница проверки: интеграция с настоящим Kerio, Windows TUN/WFP и личным
рабочим соединением требует отдельного запуска с правами администратора.
Тесты конфигурации и mock lifecycle её не заменяют.

Контракт 0.14.10:

- Изменение сетевой топологии не останавливает здоровый TUN. После 2 секунд
  стабильной топологии проверяется текущий защищённый выход; только неудачи,
  подтверждённые за 10 секунд, запускают существующее восстановление. Проверка
  делит mutex с обычным health monitor и игнорирует результаты после смены
  ядра, операции, сервера, топологии, ручного отключения, сна или offline.
  Изменения во время подключения не прерывают его итоговую проверку.
- При политике DNS `routing` в `bypass` конечное EXE-исключение для `tun-in` стоит перед IPv6 reject,
  sniff, hijack DNS и пользовательскими VPN/блокирующими правилами. DNS к
  собственному peer TUN остаётся локальным hijack; иной DNS исключённого EXE
  сохраняет исходное назначение. Health inbounds сохраняют маршрут proxy.
- Windows сопоставляет пользовательские списки EXE без учёта регистра.
  Полный путь сравнивается целиком. Старые записи только с именем
  сравниваются с последним сегментом пути. Оба вида совпадений используют
  `process_path_regex` и действуют и для трафика, и для DNS-правил,
  если выбранная политика DNS использует маршрутизацию приложений.
- Для захваченного IPv4-трафика исключение EXE в `bypass` стоит раньше
  правил сайтов. Частный IP направляется в direct раньше пользовательских
  правил сайта. Для публичных адресов пользовательские правила применяются
  раньше включения приложения в `selected` и раньше выхода по умолчанию.
- Политика DNS `vpn` используется по умолчанию, если в профиле отсутствует
  сохранённая политика. Она включает `strict_route` во всех режимах,
  перехватывает порт 53 до EXE-исключений и разрешает публичные имена через
  `dns-proxy`. Локальные суффиксы сохраняют прямой DNS. Маршрут веб-трафика
  к российским сайтам по-прежнему определяют прежние правила geosite/geoip.
  Сохранённая политика `routing` продолжает работать.
- При политике DNS `routing` `strict_route` включён в `full`. В раздельных режимах он выключен, кроме
  IPv4-only TUN с неизвестным DisabledComponents или возможными переходными
  IPv6-интерфейсами. Подтверждённые биты `0x11` позволяют выключить его и без
  IPv6 TUN; обычная политика блокировки IPv6 сохраняет перехват/отказ для
  защищённого трафика. Глобальная защита DNS от multihomed-запросов в split
  без Kill switch намеренно уступает совместимости с DNS другого VPN.
- Снимок до запуска ядер выбирает физический подключённый интерфейс с IPv4
  default route, ранжируя его по метрике маршрута+интерфейса. DNS берётся с
  этого же интерфейса; при его отсутствии — 1.1.1.1. Virtual/TUN с меньшей
  метрикой не заменяет найденный физический выход. При ошибке обнаружения
  остаётся auto_detect_interface; источник/наличие привязки логируются без имён
  адаптеров/адресов. Windows-настройки не записываются.
- `bind_interface` применяется к удалённым native proxy, каждому члену пула,
  direct fallback и direct DNS. Loopback SOCKS bridge не привязывается к
  физическому NIC. Xray получает `sockopt.interface` для удалённых соединений,
  включая отдельный XHTTP downloadSettings, без изменения импортированного
  объекта. Более конкретные корпоративные Windows-маршруты обходят /0 TUN
  нативно; они не переписываются и не привязываются к физическому direct.
- Kill switch не расширяет разрешения общей службы DNS Windows; корпоративный
  DNS при нём, два VPN с принудительными полными маршрутами и частичное
  отключение IPv6 `0x10` остаются отдельными интеграционными ограничениями.
- Локальные mixed/SOCKS/DNS порты выбираются единым `src/loopback-port.js`:
  временно проверяются TCP и UDP на одном номере, ресурсы закрываются; при
  EACCES/EADDRINUSE до 20 попыток чередуют TCP и UDP ephemeral allocator,
  поскольку Windows резервирует разные диапазоны. API/TCP-only порты не
  требуют UDP. Окончательный bind всё ещё может проиграть гонку после снимка;
  startup error не скрывается. Потребители — main/probe и real-core fixtures.

Регрессии: `test/connection-lifecycle.test.js`, `test/windows-dns.test.js`,
`test/singbox.test.js`, `test/xray.test.js`, `test/core-security-config.test.js`,
`test/tunnel-pool.test.js`, `test/xray-group.test.js`,
`test/loopback-port.test.js`, `test/excluded-traffic.test.js`.
Реальная проверка EXE через loopback mixed inbound подтверждает точный путь:
выбранный процесс обходит синтетический reject и получает TCP echo;
одноимённый EXE с другим путём получает reject без обращения к echo.
Источник Windows /0:
https://github.com/SagerNet/sing-tun/blob/v0.8.14/tun_rules.go;
WFP strict-route: https://github.com/SagerNet/sing-tun/blob/v0.8.14/tun_windows.go;
Xray NIC: https://github.com/XTLS/Xray-core/blob/v26.3.27/transport/internet/sockopt_windows.go.

Ступенчатые HTTPS-пробы REALITY и XHTTP используют общий бюджет проверки.
При бюджете 3000 мс и двух молчащих адресах третий стартует примерно через
800 мс и получает около 2200 мс на ответ. При бюджете меньше 1200 мс шаг
сокращается до трети бюджета. Подключение, переключение, восстановление,
диагностика и фоновые проверки используют один порядок запуска. Сценарий
с двумя молчащими адресами покрыт в `test/connectivity-race.test.js`.

## История проверок

2026-11-30 (REALITY/XHTTP probe pacing & reserve backoff): для профилей с `security === 'reality'` или `transport === 'xhttp'` проверка `checkTunnelConnectivity` / `checkTunnelReadiness` (`src/latency.js`, `probeStaggerMs`) использует ступенчатый запуск целей (`400 мс`), чтобы не создавать залп из 3 одновременных хэндшейков при пробе, переключении и проверке поднятого TUN (при быстрой ошибке первой цели следующая запускается сразу; для остальных транспортов сохраняется прежний параллельный запуск). В `src/reserve-monitor.js` неуспешные резервные проверки получают увеличенный интервал повторной проверки (`FAILED_INTERVAL_MS = 120000 мс` вместо `30000 мс`). В `src/main.js` таймаут проверки поднятого TUN увеличивает паузу повтора с 250 до 500 мс, а сетевой сбой уже запущенного ядра в режиме `auto` записывается в историю/список сбойных серверов перед failover. Покрытие: `test/connectivity-race.test.js`, `test/reserve-monitor.test.js`, `test/connection-lifecycle.test.js`, `test/server-probe.test.js` (112/112 pass).

0.14.9: в режиме `selected` с политикой DNS `routing` запросы, владельцем
которых ядро определило `svchost.exe`, направляются в `dns-proxy`. Windows DNS
Client выполняет запросы от общей службы, поэтому пути выбранных EXE для этих
запросов не совпадают. Правило добавлено после локальных, пользовательских,
российских доменных правил и правил приложений; доменные исключения сохраняют
приоритет. Соединения самого `svchost.exe` не добавляются в список VPN-приложений.
Запросы от других невыбранных процессов сохраняют `dns-direct`; в режимах
`full`/`bypass` и при политике `vpn` нового правила нет. DNS без распознанного
владельца этим правилом не охватывается. Общие DNS-запросы нельзя разделить по
исходным приложениям. Регрессии: `test/singbox.test.js`; валидация конфигурации
и старт ядра: `test/core-security-config.test.js`. Проверка работы Codex в
раздельном режиме на установленной 0.14.9 остаётся необходимой.

0.14.5: `src/windows-dns.js` до запуска TUN читает IPv4 маршруты по умолчанию,
состояние интерфейсов и их DNS. Выбирается подключённый интерфейс с минимальной
суммой метрик; `temple-tun*`, IPv6 и localhost исключены. При ошибке обнаружения
используется прежний публичный резерв 1.1.1.1. `main.js` всегда передаёт этот
снимок в `dns-direct` как UDP с прямым dialer по умолчанию, независимо от Kill switch.
После чтения проверяется актуальность операции подключения. `strict_route`
сохраняется; DNS правила доменов и приложений не меняются. Системные настройки
не записываются. Источник DNS отмечается в журнале без сетевых адресов.
Проверки: `test/windows-dns.test.js`, `test/connection-lifecycle.test.js`,
`test/singbox.test.js`, `test/core-security-config.test.js`. Живая диагностика
до исправления: прямой DNS через TUN не отвечал за 4 секунды; при ожидании
15 секунд ответ пришёл за 5,3 секунды, DNS health через VPN отвечал за 71 мс.
Проверка прямого DNS после обновления установленного клиента остаётся отдельной
проверкой; unit-тесты и валидатор ядра не подтверждают исправление на машине.

0.14.6: sing-box 1.13.20 отвергает UDP DNS `detour: direct`, если прямой
outbound не содержит дополнительных настроек: `detour to an empty direct
outbound makes no sense`. `check` при этом успешен. Параметр удалён; новый UDP
DNS использует прямое соединение по умолчанию. Регрессионный тест запускает
настоящее ядро без TUN/запросов/личных профилей и ждёт `sing-box started`.
Эта ошибка конфигурации DNS распознаётся до общей классификации `start service`
как ошибки TUN. Живая проверка после установки требуется отдельно.

Установщик 0.14.6: `build/installer.nsh` переопределяет NSIS
`customCheckAppRunning` до удаления старой версии/замены файлов. Проверяет образ
`${APP_EXECUTABLE_FILENAME}`, `build/close-app.ps1` отправляет WM_CLOSE через
`CloseMainWindow` и ожидает
до 10 секунд. Штатный выход выполняет существующий `before-quit`: остановка
ядер, очистка session-защиты/сохранение always-защиты, flush журнала. При
зависании завершает только заранее отслеженное дерево клиента,
без глобального завершения sing-box/xray. Идентичность процесса проверяется по
PID, имени и CreationDate перед остановкой, включая потомков после выхода
родителя. После принудительного завершения
разрешено продолжать только при nsProcess 603 (образ не найден); иные результаты
останавливают установку. Заголовок установщика требует administrator, сохраняя
выбор области установки. Аварийное завершение не гарантирует штатную очистку
WFP; фильтры проверяются при следующем запуске клиента.

Проверка закрытия: `test/installer-shutdown.test.js` запускает невидимое тестовое
окно без перехвата фокуса, отдельный процесс-ядро и посторонний процесс. Проверяет
штатный выход, зависание, выход родителя с оставшимся ядром и отсутствие клиента;
после проверки все тестовые процессы и файлы удаляются. Реальные пользовательские
подписки/настройки и другие программы для этого теста не используются.

0.14.7: NSIS `File /oname=temple-close-app.ps1` извлекал помощник в `$OUTDIR`,
но `nsExec` запускал `$PLUGINSDIR/temple-close-app.ps1`. Прямой тест PowerShell
это не обнаруживал. Теперь `/oname` содержит полный путь `$PLUGINSDIR` и не
изменяет `$OUTDIR`. `test/installer-shutdown.test.js` дополнительно компилирует
и выполняет настоящий `customCheckAppRunning`, проверяет закрытие приложения
с пробелами в имени, неизменный `$OUTDIR` и отсутствие помощника в папке
установки. Тест не устанавливает продукт и не обращается к пользовательским
подпискам. Старый хук завершался с кодом 1; исправленный хук проходит этот сценарий.

0.14.4: перед созданием Windows TUN `src/windows-ipv6.js` читает DWORD
`HKLM/SYSTEM/CurrentControlSet/Services/Tcpip6/Parameters/DisabledComponents`
без изменения системы. Значение переводится из signed DWORD в UInt32; бит
`0x10` отключает назначение IPv6 TUN, DNS использует `ipv4_only`. Биты переходных
туннелей (`0x01`) и предпочтения IPv4 (`0x20`) отдельно не меняют адреса TUN.
Отсутствующее значение означает 0; ошибка/тайм-аут/неверный тип сохраняет IPv6.
После асинхронного чтения проверяется поколение подключения. До 0.14.10 `strict_route`
всегда сохранялся: sing-tun v0.8.14, используемый sing-box 1.13.20, при отсутствии
IPv6-адреса устанавливает WFP `block ipv6` (кроме разрешённого процесса ядра).
Источник: https://github.com/SagerNet/sing-tun/blob/v0.8.14/tun_windows.go.
Покрытие: `test/windows-ipv6.test.js`, `test/singbox.test.js`,
`test/connection-lifecycle.test.js`. Реальные пакеты и запуск на ПК с отключённым
IPv6 требуют отдельной проверки; реестр рабочей машины для теста не изменяется.

- `test/connection-lifecycle.test.js` covers policy-only changes, protection
  transitions, shutdown without a file logger, update cancellation, delayed
  saves, and deletion of the final subscription.
- `test/singbox.test.js` covers exact-path routing and name-only fallback; the
  generated exact-path configuration passes the bundled sing-box validator.
- `test/security-settings.test.js` covers WFP arguments, serialization, and
  error mapping.
- Real packet behavior still requires an elevated Windows test with IPv4, IPv6,
  DNS, process-path collisions, core failure, sleep/resume, and application exit.
