# tt-stand

Консольный инструмент только для чтения для диагностики тестовых стендов: логи из VictoriaLogs и
метрики через Grafana, разбор HTTP-трафика и JWT-токенов, MongoDB напрямую или через SSH,
состояние Kubernetes без `kubectl`, коммит по тегу образа и честный отчёт о полноте результата.
Данные отдаются как есть; при заданной `namespaceScope` записи вне области исключаются, а
неразмеченные строки помечаются `unknown` с признаком неполноты.

## Оглавление

- [Установка](#установка)
- [Быстрый старт](#быстрый-старт)
- [Настройка](#настройка)
- [Команды](#команды)
- [Контракт вывода](#контракт-вывода)
- [Классы ошибок](#классы-ошибок)
- [Скилл для агента](#скилл-для-агента)
- [Чего инструмент не делает](#чего-инструмент-не-делает)

## Установка

```text
npm install -g @rizias/tt-stand
```

Нужен Node.js 22.19.0 или выше (Windows, Linux, macOS). Клиент Kubernetes встроен, `kubectl` не нужен.
Подробности установки и работы в PowerShell — в [install.md](skills/tt-stand/references/install.md).

## Быстрый старт

```text
tt-stand config init
```

Команда создаёт `~/.tt-stand/config.json` и профиль `default` (с пустым каркасом `credentials.json`
версии 2 и правами `0600` на POSIX). В `~/.tt-stand/profiles/default/profile.json` укажите
`connections.grafana.baseUrl`, а в `credentials.json` рядом — доступ под `connections.grafana`
(`kind: "basic"` с `login`/`password` либо `kind: "token"` с `token`). Проверка:

```text
tt-stand config --json
tt-stand datasources
tt-stand logs fields --field kubernetes.pod_namespace --start -1h --end now
tt-stand logs search --value "<значение>" --start -2d --end now
```

Для Kubernetes задайте `connections.kubernetes.kubeconfig` (проверка: `tt-stand k8s pods`).
Для MongoDB добавьте запись `kind: "mongodb"` с `uri` и `defaultDatabase` (проверка: `mongo` с
`{"ping":1}` через `--query-file`). Любое подключение направляется через SSH вложенным полем `ssh` —
см. [configuration.md](skills/tt-stand/references/configuration.md#подключение-через-ssh).

## Настройка

Каталог состояния `~/.tt-stand/` содержит `config.json` и профили `profiles/<имя>/` (`profile.json`,
`credentials.json`, `journal/`). Профиль выбирается через `--profile`, `TT_STAND_PROFILE`,
`defaultProfile` в `config.json` или как единственный доступный; общий файл — через `--config` или
`TT_STAND_CONFIG`.

В схеме `schemaVersion: 2` подключения лежат в словаре `connections` (до одной Grafana, до одного
Kubernetes, любое число MongoDB). `credentials.json` версии 2 зеркалит ту же структуру:
`schemaVersion: 2` и `connections.<имя>` (включая вложенный `ssh.passphrase`). При наличии
`connections.<имя>.ssh` инструмент идёт строго через SSH, без `ssh` — напрямую. Профили и
`credentials.json` версии 1 читаются без миграции; смешивать схемы в одном файле нельзя.

| Поле                                       | Тип                | Умолчание                             | Что делает                                                                               |
| ------------------------------------------ | ------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `connections.<имя>.description`            | строка             | нет                                   | необязательное описание подключения (`grafana`, `kubernetes`, `mongodb`)                 |
| `connections.grafana.baseUrl`              | строка, URL        | нет                                   | базовый адрес Grafana                                                                    |
| `connections.grafana.credentialsFile`      | строка, путь       | `credentials.json` в каталоге профиля | файл доступа Grafana (и её `ssh.passphrase`, если задан отдельно)                        |
| `connections.grafana.timeoutSeconds`       | число > 0          | нет                                   | таймаут одного HTTP-запроса; без поля ожидание не ограничено                             |
| `connections.grafana.datasourceUid`        | строка             | нет                                   | источник логов по умолчанию (иначе при нескольких источниках — `datasource_ambiguous`)   |
| `connections.grafana.metricsDatasourceUid` | строка             | нет                                   | источник метрик по умолчанию (иначе выбирается единственный `isDefault: true`)           |
| `connections.grafana.logsTransport`        | строка             | `auto`                                | маршрут логов: `auto`, `proxy`, `plugin` (`resource`/`export`/`ds-query`) или `ds-query` |
| `connections.kubernetes.kubeconfig`        | строка, путь       | `KUBECONFIG`, затем `~/.kube/config`  | путь к kubeconfig или каталогу с файлами                                                 |
| `connections.kubernetes.context`           | строка             | текущий контекст kubeconfig           | имя контекста кластера                                                                   |
| `connections.<имя>.uri` (MongoDB)          | строка, URI        | нет                                   | адреса MongoDB без секретов (в прямом режиме без `proxyHost`/`proxyPort`)                |
| `connections.<имя>.defaultDatabase`        | строка             | нет                                   | база по умолчанию для запросов `mongo` без `--database`                                  |
| `connections.<имя>.timeoutSeconds`         | число > 0          | `30`                                  | общий таймаут вызова MongoDB в секундах                                                  |
| `connections.<имя>.ssh.host`, `port`       | строка, 1..65535   | порт `22`                             | адрес и порт SSH-сервера                                                                 |
| `connections.<имя>.ssh.username`           | строка             | нет                                   | пользователь SSH                                                                         |
| `connections.<имя>.ssh.privateKeyPath`     | строка, путь       | нет                                   | путь к приватному SSH-ключу                                                              |
| `connections.<имя>.ssh.knownHostsPath`     | строка, путь       | `~/.ssh/known_hosts`                  | файл доверенных ключей SSH-серверов                                                      |
| `connections.<имя>.ssh.timeoutSeconds`     | число > 0          | `30`                                  | таймаут установления SSH-подключения в секундах                                          |
| `namespaceScope`                           | список строк       | нет                                   | образцы имён namespace, видимых инструменту                                              |
| `repositoryRoots`                          | список строк, пути | пусто                                 | каталоги с репозиториями для поиска веток командой `image`                               |
| `journal.directory`                        | строка, путь       | `journal` внутри профиля              | каталог журнала вызовов профиля                                                          |

Подробности профилей, SSH и области видимости — в [configuration.md](skills/tt-stand/references/configuration.md),
приёмы работы с MongoDB — в [mongodb.md](skills/tt-stand/references/mongodb.md).

## Команды

| Команда                                                                                                                        | Что делает                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `logs query (--query <LogsQL> \| --query-file <путь>) --start <время> --end <время> [--limit N]`                               | произвольный запрос к хранилищу логов                                      |
| `logs search --value <значение> [--value ...] --start <время> --end <время> [--limit N]`                                       | поиск строк по одному или нескольким значениям                             |
| `logs http [--query <LogsQL> \| --query-file <путь> \| --value <значение> ...] --start <время> --end <время> [--limit N]`      | поиск плюс разбор HTTP-трафика и раскрытие JWT-токенов                     |
| `logs fields --field <имя поля> --start <время> --end <время> [--query <LogsQL> \| --query-file <путь>] [--limit N]`           | значения поля в логах за период                                            |
| `metrics query (--query <PromQL> \| --query-file <путь>) --start <время> --end <время> [--step <шаг>]`                         | ряд метрики за период                                                      |
| `metrics instant (--query <PromQL> \| --query-file <путь>) [--time <время>]`                                                   | значение метрики на момент времени                                         |
| `metrics labels [--label <имя>] [--match <селектор> ...] [--start <время>] [--end <время>]`                                    | имена меток либо значения одной метки                                      |
| `metrics series --match <селектор> [--match ...] [--start <время>] [--end <время>]`                                            | наборы меток рядов по селектору                                            |
| `batch --file <пакет.json> --out <каталог> [--start <время>] [--end <время>] [--view <вид.json>] [--baseline <manifest.json>]` | пакет запросов, полные файлы ответов, автономные HTML-графики и сравнение  |
| `token [--value <строка>]`                                                                                                     | раскрытие JWT: заголовок, полезная нагрузка, сроки                         |
| `k8s pods [--namespace <ns>]`                                                                                                  | поды, рестарты и образы контейнеров                                        |
| `k8s log <под> [--namespace <ns>] [--container <имя>] [--previous]`                                                            | вывод контейнера (`--previous` — предыдущий запуск)                        |
| `k8s events [--namespace <ns>]`                                                                                                | события кластера по окружению                                              |
| `k8s history <рабочая нагрузка> [--namespace <ns>]`                                                                            | история выкаток Deployment                                                 |
| `k8s get <ресурс> [--namespace <ns>] [--name <имя>]`                                                                           | чтение любого разрешённого ресурса кластера                                |
| `image <имя-образа:тег>`                                                                                                       | коммит и ветки-кандидаты по тегу образа                                    |
| `env`                                                                                                                          | полный каталог namespace из логов без периода в пределах `namespaceScope`  |
| `datasources`                                                                                                                  | список источников Grafana с ролями, UID, типом и `isDefault`               |
| `mongo (--query <JSON> \| --query-file <путь>) [--server <имя>] [--database <база>]`                                           | читающая команда MongoDB (Canonical Extended JSON, типы BSON сохраняются)  |
| `config [--json]`                                                                                                              | эффективные настройки, источники полей и признаки заданности секретов      |
| `config init [--profile <имя>] [--force]`                                                                                      | создание профиля в схеме v2 (перезапись с подтверждением или `--force`)    |
| `config profiles`                                                                                                              | список профилей и состояние их настройки без раскрытия значений            |
| `init [путь к проекту] [--for claude,agents]`                                                                                  | установка скилла агентам                                                   |
| `update`                                                                                                                       | обновление пакета до последней версии (`npm i -g @rizias/tt-stand@latest`) |

Общие флаги: `--human`, `--json`, `--config <путь>`, `--profile <имя>`, `--version`/`-v`.
`--datasource-uid <uid>` выбирает источник Grafana в `logs`, `env`, `metrics` и пунктах `batch`.
`--query-file <путь>` передаёт выражение дословно, минуя экранирование оболочки. Подробно — в
[commands.md](skills/tt-stand/references/commands.md) и [batch.md](skills/tt-stand/references/batch.md).

## Контракт вывода

По умолчанию ответ — один JSON-объект в stdout (`--human` — человекочитаемый вид); ошибки аргументов
до запроса печатаются кратко в stderr (для JSON передайте `--json`). Код `0` — команда выполнена
(включая пустой или неполный результат); ненулевой код — отказ.

```json
{
  "ok": true,
  "command": "datasources",
  "data": [],
  "summary": { "count": 0 },
  "echo": { "ignoredFlags": [] },
  "incomplete": false,
  "incompleteReasons": [],
  "errorClass": null,
  "error": null
}
```

> [!IMPORTANT]
> Пустой результат при `incomplete: true` не означает «ничего не было».

Подробно о полях, режимах вывода и журнале вызовов — в [output.md](skills/tt-stand/references/output.md).

## Классы ошибок

| Класс                                                                                      | Значение                                                                           |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `bad_request`                                                                              | некорректная команда или сочетание аргументов                                      |
| `credentials_missing`, `credentials_incomplete`                                            | отсутствует файл доступа или обязательное поле                                     |
| `auth_failed`, `datasource_list_forbidden`, `datasource_not_found`, `datasource_ambiguous` | отказ авторизации, поиска или неоднозначность источника Grafana                    |
| `logs_transport_unavailable`                                                               | закреплённый в `logsTransport` маршрут недоступен на сервере                       |
| `timeout_client`, `upstream_error`, `stream_aborted`                                       | отказ сервера, таймаут или обрыв чтения                                            |
| `ssh_connection_failed`, `ssh_host_key_invalid`, `ssh_auth_failed`                         | подключение, проверка ключа хоста или аутентификация SSH                           |
| `mongo_auth_failed`, `mongo_access_forbidden`, `mongo_query_failed`                        | аутентификация, права чтения или выполнение запроса MongoDB                        |
| `metrics_query_rejected`                                                                   | сервер метрик отклонил запрос или превышен его предел                              |
| `config_invalid`, `config_exists`                                                          | ошибка конфигурации, отсутствие явного файла или конфликт создания в `config init` |
| `profile_missing`, `profile_ambiguous`, `profile_incomplete`                               | профиль не найден, не выбран среди нескольких или не заполнен для команды          |
| `namespace_out_of_scope`                                                                   | запрошенный namespace вне `namespaceScope`                                         |
| `token_invalid`                                                                            | JWT/JWS не разобран                                                                |
| `kubeconfig_missing`, `kubeconfig_ambiguous`, `kubeconfig_invalid`, `kube_context_missing` | проблема kubeconfig или контекста Kubernetes                                       |
| `k8s_access_forbidden`, `k8s_resource_not_found`, `k8s_resource_ambiguous`                 | отказ RBAC, отсутствие или неоднозначность ресурса discovery                       |
| `k8s_upstream_error`, `pod_not_found`, `previous_log_unavailable`                          | отказ Kubernetes API, отсутствие пода или лога предыдущего запуска                 |
| `git_unavailable`                                                                          | `git` не найден в `PATH`                                                           |
| `skill_copy_skipped`                                                                       | часть копий скилла пропущена при установке (`data.skipped`)                        |
| `output_write_failed`, `report_render_failed`                                              | ошибка записи результата пакета или построения локального отчёта                   |

## Скилл для агента

Скилл `skills/tt-stand/SKILL.md` и справка в `references/` едут внутри пакета и обновляются вместе с
CLI. Установка — `tt-stand init` (интерактивно выбирает область и конкретный каталог: `~/.claude/skills`,
`~/.codex/skills`, `~/.agents/skills`, проект или свой путь) либо `tt-stand init <проект> --for claude|agents`.
Свои заметки о стенде кладите прямо в папку скилла: программа их не трогает, агент читает их первыми.

- [commands.md](skills/tt-stand/references/commands.md) — команды подробно и права в кластере
- [output.md](skills/tt-stand/references/output.md) — контракт вывода, примеры ответов и журнал вызовов
- [configuration.md](skills/tt-stand/references/configuration.md) — профили, SSH, область видимости
- [mongodb.md](skills/tt-stand/references/mongodb.md) — чтение коллекций, BSON и агрегации MongoDB
- [install.md](skills/tt-stand/references/install.md) — установка и запуск из PowerShell
- [batch.md](skills/tt-stand/references/batch.md) — пакетные запросы, графики и сравнение периодов
- [query-planning.md](skills/tt-stand/references/query-planning.md) — порядок поиска по логам и нагрузке

Уведомление о новой версии появляется в терминале раз в сутки; обновление — `tt-stand update`,
копии скилла синхронизируются на следующем запуске.

## Чего инструмент не делает

- Не выполняет изменяющих запросов к Grafana, VictoriaLogs, Prometheus, Kubernetes и MongoDB.
- Не переключает подключение с `ssh` на прямое при ошибке туннеля.
- Не печатает секреты в выводах конфигурации, ошибках и журнале вызовов.
- Не порождает за пользователя варианты запроса, не режет период и не скрывает неполноту данных.

Устройство кода — в [docs/architecture.md](docs/architecture.md).
