# CLAUDE.md — ioBroker.dl-manager

> Gemeinsame ioBroker-Wissensbasis: `../CLAUDE.md` (lokal, nicht im Git). Standards dort, Projekt-Spezifisches hier.

## Projekt

**ioBroker Download Manager** — ein Adapter, eine Instanz, jedes Download-Programm, das der Katalog kennt
(`src/lib/programs/catalog.ts` ist die Liste; Gate A15 hält sie gegen die Download-Clients von Sonarr und Radarr).
Je Programm ein Gerät, je Download ein Kanal mit Einzel-Datenpunkten, Summen für Blockly.

- **GitHub:** https://github.com/krobipd/ioBroker.dl-manager
- **npm:** https://www.npmjs.com/package/iobroker.dl-manager
- **Runtime-Deps:** `@iobroker/adapter-core` und `@iobroker/dm-utils` (Gerätemanager-Karten); fetch, WebSocket, node:crypto aus Node ≥ 22

## Architektur

```
src/main.ts                      → Lebenszyklus: I18n (erste Anweisung) → `checkPollInterval` (ein Intervall, das keine Zahl
                                   ist, ist der Einstellungsfehler) → Plätze des Aufrufbudgets aus `call-budget.json` →
                                   Speicher-Objekt von 0.3.x in die Datei (einmal) →
                                   Programme aus `native.programs` in den Speicher (einmal) → native-/common-Schlüssel
                                   migrieren → einen offenen Umzug fertig machen (`resumeMoves`, was offen bleibt, hält `HeldIds`) → Objektspeicher
                                   laden → settleDevices (IDs vergeben, last-Umzug) → Wertespeicher laden → Manifest-Objekte auffrischen (danach: ein
                                   Umzug auf `summary.last` bringt den alten Namen mit) → Gerätemanager bauen → subscribeStates("*")
                                   → ProgramManager.start; updateRows (frisch lesen, ändern, speichern, apply — ein Schritt in
                                   `Serial`), learnDeviceId (My.JD-Id), onStateChange, onUnload → closeAll (stop, letztes
                                   Wort, Plätze sichern).finally(cb); ein gescheiterter Start endet über `failStart` des
                                   Flotten-Masters `start-failure.ts` (eine error-Zeile, closeAll, Code 11 bei einem
                                   `SettingsError`, sonst 6 — eine unlesbare `programs.json` ist Code 6);
                                   ein Stopp mitten im Start (`unloading`) startet kein Programm mehr; ohne Manager setzt er zuerst
                                   `info.connection` auf falsch und wartet dann auf den Start (`closeAfterStart`), damit nach
                                   dem Rückruf nichts mehr schreibt; `ProgramManager.stop`
                                   hält jeden Runner sofort an (eine laufende Änderung, z. B. der Umzug nach einer gelernten
                                   My.JD-Id, kann länger dauern als `stopTimeout`) und stoppt danach, was die Änderung noch baute
src/lib/device-management.ts     → DlDeviceManagement (dm-utils): Karten je Zeile, Details (Objekt-ID), Hinzufügen
                                   (Programmwahl → Dialog → bei My.JDownloader Instanzwahl), Bearbeiten, Löschen, Test, Ein/Aus;
                                   jede Änderung über `DmHost.updateRows` auf den Zeilen von jetzt, kein Neustart;
                                   dm-utils bekommt das Log über `dm-log.ts` (eine empfangene Nachricht nur mit ihrem Befehl)
src/lib/dm-forms.ts              → rein: Dialog-Schemas, Zeile ↔ Dialogdaten, Duplikat-Ausdruck
src/lib/core/store.ts            → ProgramStore: `programs.json` im Datenordner der Instanz (`common.dataFolder`, im Backup),
                                   Passwort/API-Schlüssel (`SECRET_FIELDS`) versiegelt der Master `data-file.ts`; eine Zeile von
                                   0.3.0–0.4.x (`encrypted`) wird einmal mit `decrypt()` geöffnet, der nächste Schreibvorgang
                                   gibt sie dem Master im Klartext; unveränderte Zeilen schreiben nichts; kein leerer
                                   Speicher, eine unlesbare Datei (JSON, Programmliste, Geheimnis) hält den Start an; `adopt`
                                   übernimmt das Objekt von 0.3.x
src/lib/core/device-id.ts        → Geräte-ID `<programm>-<stück>` (deviceIdFor, hostPiece, settleIds), ID_SCHEME = 3, RESERVED_IDS;
                                   keepOldIds / leadToOpen: eine Zeile, deren Gerät noch nicht umgezogen ist, behält die alte ID
                                   (`idPending`) und merkt sich die neue (`idNext`, vergeben über takenIds)
src/lib/core/held-ids.ts         → HeldIds: die IDs der Umzüge, die in diesem Lauf nicht fertig wurden — dort legt der Adapter kein
                                   Gerät an, zieht keines um und löscht keines
src/lib/core/model.ts            → STATUSES, ACTIVE, ProgramDriver-Vertrag (poll/command/close, subscribe?, test?, minIntervalMs?, removable?, prepareRemoval?)
src/lib/core/datapoints.ts       → Fähigkeit → Datenpunkt (Programm- und Download-Ebene), einzige Datenpunkt-Tabelle
src/lib/core/config.ts           → Zeilen → ProgramRow {id, scheme, enabled, cfg, problem, entry?}, legacyId (ID bis 0.2.0),
                                   addressOf, programKey / sameProgram (Duplikat), Abfrage-Intervall 10 s–1 h
src/lib/core/manager.ts          → ProgramManager: Runner je Programm, apply (Zeilen live: neu/weg/geändert/umgezogen),
                                   Summen (eine Warteschlange, nie zwei gleichzeitig), Nutzer-Schreibweiche
src/lib/core/connection-test.ts  → testProgram: der Test-Knopf einer Karte (eine Zeile, ein Treiber, einmal gefragt)
src/lib/core/serial.ts           → Serial: Aufgaben nacheinander (Zeilenänderungen, Summen)
src/lib/core/devices.ts          → readDevices (nur Geräte mit Programmtyp, keine reservierte Wurzel), Offline-Stempel
src/lib/core/visibility.ts       → rein: welche Downloads einen Kanal bekommen (treeScope, Rang, Obergrenze)
src/lib/core/runner.ts           → Abfrage-Schleife je Programm, Anmelde-Sperre, pollNow nach jedem Befehl, Backoff nach Fehlschlägen;
                                   der Stopp hält den laufenden Abgleich nach dem aktuellen Download an (`tree.halt`) —
                                   ein erster Abgleich vieler Kanäle dauert sonst länger als `stopTimeout`
src/lib/core/shown.ts            → rein: was ein Download zeigt, einmal für alle Programme (Tempo, Restzeit, Ratio, Fertig-Zeit,
                                   Fehler je Status); der Runner legt es gleich nach `driver.poll()` über den Schnappschuss
src/lib/core/login-hint.ts       → rein: was die Anmelde-Warnung je Anmeldeart sagt (Ursache, wenn die Karte keine Anmeldung trägt)
src/lib/core/log-lines.ts        → rein: Sammelzeile des Starts (startLine), info-Zeile nach einem Nutzerbefehl (commandLine)
src/lib/core/tree.ts             → ProgramTree: Gerät/Kanäle/Datenpunkte gegen den Schnappschuss abgleichen, itemKey
src/lib/core/transitions.ts      → rein: welche Downloads seit der letzten Abfrage fertig/fehlgeschlagen sind (erste Abfrage: last.finishedTime)
src/lib/known-objects.ts         → jede Löschung eines eigenen Objekts läuft über `forgetObject` in main.ts; ein Umzug (Flotten-Master
                                   `datapoint-move.ts`, `move` in main.ts) nimmt den Adapter selbst (`this`), schreibt über `replace` und löscht über `deleteMoved` (an den
                                   Löschoptionen vorbei) und vergisst den Wert, der Baum wird nur beim Start gelesen
src/lib/core/states.ts           → KnownStates: EIN Wertespeicher, jeder Zustand im Speicher verglichen und je Datenpunkt der
                                   Reihe nach geschrieben (`inTurn`; `idle` beim Stopp); get (Karte, Baum),
                                   forget (fremder Schreibvorgang), remove (gelöschtes Objekt) — beide nach dem, was noch unterwegs ist
src/lib/core/summary.ts          → info.* und summary.* aus allen Programmen
src/lib/core/commands.ts         → routeState: Datenpunkt-Id → pauseAll / Befehl an Programm / ignorieren
src/lib/core/http.ts             → HttpClient: Timeout über Adapter-Timer, Cookies, keine Weiterleitungen, multipart,
                                   502/503/504 = nicht erreichbar, 429 = bis `retry-after` keine Anfrage; jede Anfrage
                                   wartet vorher auf ihren Platz im Aufrufbudget (die Wartezeit zählt nicht zur Frist)
src/lib/core/call-budget.ts      → CallBudget: jeder Aufruf hält einen Platz in jedem Fenster aus `api-limits.json` (je Host
                                   bzw. Konto, je Fensterlänge die strengste Grenze) — unterwegs, beantwortet bis ein Fenster
                                   nach der Antwort, ohne Antwort ab dem Senden; beim Stopp nach `call-budget.json` im
                                   Datenordner, beim Start zurück (sonst begänne der neue Prozess mit einer leeren Minute)
src/lib/core/wait.ts             → `waitFor`: die eine Wartezeit über die Adapter-Timer (JDownloader, NZBGet, Freebox); sofort `false`,
                                   wenn der Adapter stoppt
src/lib/core/answer.ts           → rein: Listen und Kennungen einer Programmantwort prüfen, sonst ProtocolError (ganz abgelehnt)
src/lib/core/emulated-pause.ts   → nachgebildete Programm-Pause (PauseStore im native des paused-Objekts); `pauseEach`/`resumeEach`
                                   für Programme mit einem Aufruf je Download (eine Ablehnung übersprungen, ein Ausfall behält,
                                   was schon angehalten bzw. noch nicht fortgesetzt ist)
src/lib/core/own-removals.ts     → OwnRemovals: was der Adapter selbst entfernt hat und das Programm unter seinen Ergebnissen stehen lässt
                                   (aria2), räumt die nächste Abfrage dort weg; gemerkt im native des Ordners `downloads` samt Kennung
                                   des Programmlaufs — was der Nutzer selbst entfernt hat, bleibt liegen
src/lib/core/{errors,ids,units,redact,version,status}.ts → Fehlerklassen, Kennungen, Einheiten + Lesehelfer der Antworten,
                                   Geheimnisse, Programmversion (neu gelesen nach jedem Fehlschlag), unbekannter Status → queued,
                                   `loadingStatus` (ladend/wartend/prüfend) und `heldStatus` (Status in einem pausierten Programm)
src/lib/programs/catalog.ts      → die EINZIGE Programmliste: Typ, Name, Familie, Standard-Port/-Pfad, Anmeldeart → needsOf,
                                   baseUrl; liest der Kern, jeder Client, die Duplikatprüfung und die Dialoge
src/lib/programs/registry.ts     → Katalog + Treiber (DRIVERS) → PROGRAMS, findProgram
src/lib/programs/retry-extra.ts  → der Knopf `retry` der beiden Usenet-Programme SABnzbd und NZBGet
src/lib/programs/<typ>/          → client.ts (Transport + Anmeldung), map.ts (Rohantwort → Modell, Status-Tabelle),
                                   driver.ts (Fähigkeiten, Extras, Befehle)
src/lib/{enum-carry,datapoint-move,known-objects,object-removal,adapter-fake,err-text,native-key-migration,data-file,dm-log,start-failure,log-once,actionable-problems}.ts → Kopien aus .consistency-master (byte-gleich);
                                   jeder Zugriff auf den Datenordner (`programs.json`, `call-budget.json`) über data-file.ts
src/lib/{device-icons,i18n}.ts   → eigene Dateien nach Flotten-Muster
src/lib/api-limits.{json,ts}     → Limits jeder Gegenstelle (lokale Programme `network: "private"`: pyLoads 100/min je Host;
                                   My.JDownloader: eigener Deckel je Konto); liegt in src/, im Paket über `files`; das
                                   Aufrufbudget und die pyLoad-429-Meldung lesen ihre Zahlen daraus
admin/jsonConfig.json, admin/icons/*.svg → Einstellungsseite (Gerätemanager + Allgemein + Spenden), Piktogramme je Familie
```

## Design-Entscheidungen

_Je Nummer ein Regel-Satz; Beleg, Messung und Verlauf stehen in `.claude/dev-history.md`. Was krobi als Grundentscheidung
abgenommen hat, steht nur im versiegelten Block darunter. Code und Recherche verweisen auf die Nummern: Sie bleiben._

1. Versiegelt: D-01.
2. Versiegelt: D-02.
3. Versiegelt: K1.
4. Versiegelt: K2.
5. Versiegelt: K3.
6. Versiegelt: K4.
7. **`treeScope` (`all` / `withoutCompleted` / `unfinished`) und `maxDownloads` (0 = alle) setzen D-06 um** — Auswahl und Rang stehen allein in `visibility.ts`.
8. Versiegelt: K5.
9. **Passwort und API-Schlüssel versiegelt der Flotten-Master `data-file.ts` (`secrets`), nie `encryptedNative`-Punkt-Schlüssel (Prüfbot W1093/W1103)** — ein Geheimnis, das sich nicht entschlüsseln lässt, beendet den Start (Code 6); Zeilen von 0.3.0–0.4.x (`encrypted`, einmal mit `decrypt()` geöffnet) und bis 0.2.0 (wie eingetippt) liest `store.ts` weiter.
10. **Ein Download hat den Datenpunkt `remove` nur, solange sein Treiber ihn so entfernen kann, wie der Schalter `deleteFiles` es verlangt, sofort oder sobald das Programm ihn fertig verarbeitet hat (`removable`; D-04, D-13); ein Druck davor wartet im Speicher (`ProgramRunner.remove`), und jede Abfrage prüft neu** — der Schalter steht allgemein in den Einstellungen, sonst je Karte eines Programms mit `deletesFiles` im Katalog; ändern sich Zustand oder Schalter, kommt der Datenpunkt wieder. Entfernt heißt: Er steht in keiner Liste des Programms mehr, aus der der Treiber liest, auch nicht im Verlauf (NZBGet: `GroupFinalDelete`; ein unfertiger Download hat dort `remove` nur bei eingeschaltetem Schalter, ein noch nicht geholter Link immer: geparkt, und erst als Link im Verlauf gelöscht).
11. **JDownloader über My.JDownloader ist ein eigener Programmtyp** (`jdownloader-cloud`) mit demselben Treiber und zweitem Transport, höchstens alle 30 s, ohne Push.
12. **Während der nachgebildeten Pause (K4; jedes Programm außer JDownloader, Deluge, SABnzbd, NZBGet, pyLoad und qBittorrent ≥ 5.3) hält jede Abfrage an, was läuft, und das Ende der Pause startet genau das (krobi 2026-12-23 11:44, 12:49)** — gleich ob hinzugefügt, fortgesetzt oder erzwungen, vom Adapter, vom Nutzer oder von anderer Software; nur die Abfrage direkt nach einem Stopp verschont ihn. Was nur geprüft oder verschoben wird, bleibt in Ruhe, wo das Programm nicht sagt, ob es vorher stand.
13. **Ein Gerät und ein Datenpunkt ziehen nur über den Flotten-Master `datapoint-move.ts` um (`moveDatapoints`, beim Start `resumeMoves`; Werkzeug-Runden 189 und 204)** — die Zeile führt zum alten Gerät, bis es umgezogen ist, sonst löschte der Start es als Gerät ohne Zeile; eine gelöschte Zeile nimmt ihr Gerät mit, eine ausgeschaltete behält es offline.
14. **Eine Kartenänderung wird in `programs.json` gespeichert und live übernommen (`ProgramManager.apply`; D-07, D-11)** — die Instanz startet nicht neu, und weil die Programme nie im Instanzobjekt stehen, kann die Einstellungsseite keine Programmliste zurückschreiben.
15. **Doppelt ist dieselbe Adresse (Host, tatsächlicher Port und Pfad, ohne Schema) oder dasselbe My.JDownloader-Konto samt Instanz (D-07)** — der Dialog weist es ab, der Adapter fragt die zweite Zeile nicht (`same program as <id>`); eine ausgeschaltete Zeile fragt nichts und zählt nicht.
16. **Die Geräte-ID `<programm>-<stück>` vergibt der Adapter einmal beim Hinzufügen und rechnet sie nie neu (`native.idScheme = 3`)** — My.JDownloader die letzten 4 Zeichen der Konto-Id, lokal der Rechner aus der Adresse, belegt → nächste Stufe (`device-id.ts`); der Name ist nur Anzeigename, ein ID-Feld gibt es nicht.
17. **Ein Wertespeicher (`KnownStates`)** — jeder Zustand im Speicher verglichen und auch dort gelesen (Karte, Baum), nie einzeln aus der Datenbank; je Datenpunkt ein Schreibvorgang nach dem anderen, der Stopp antwortet erst danach; ein fremder Schreibvorgang (ack:false) und ein gelöschtes Objekt lassen ihn vergessen; abonniert wird vor dem Start.
18. **Eine Karte warnt nur bei einem echten Fehler** — eine Zeile, die nicht laufen kann, mit ihrem Problem (ihr `error` sagt `Unknown`), sonst mit dem Text des Programms; `Unknown` und leer zeichnen kein Warndreieck (dm-gui zeigt jeden Text).
19. **Ein Gerätemanager-Dialog sperrt OK über `applyDisabledRule` aus allen Feldprüfungen (`applyRuleOf`)** — `validatorNoSaveOnError` und `validatorErrorText` wirken dort nicht; kein Feld-Ausdruck enthält das Wort `return` (json-config läuft ihn sonst ohne eigenes `return`), eingebettete Werte gehen durch `literal()`, Radio-Beschriftungen sind einfache Zeichenketten (`tText`), weil json-config sie roh zeigt.
20. Versiegelt: D-08.
21. **Die vier Werte aus D-09 heißen `last.finished`, `last.finishedTime`, `last.failed`, `last.failedTime`** — bis 0.2.0 flach, der Start zieht sie einmal um. In der Übersicht zählt beim ersten Abgleich eines Programms (Start, eingeschaltete oder geänderte Karte, Umzug) der neueste Fund aller Programme (`ProgramManager.writeLast`), danach wird jeder geschrieben, auch bei gleichem Namen.
22. **My.JDownloader wird über die gespeicherte Konto-Id verbunden, der Name ist nur Rückfall für eine Zeile ohne Id** — eine Zeile aus 0.2.0 behält ihre alte ID (`idPending`), bis die erste Verbindung die Id nennt, dann zieht das Gerät live um.
23. **Auf info steht das Ergebnis einer Kartenänderung genau einmal und beim Start eine Sammelzeile, sonst ist ein Ausfall ein Zustand (debug)** — dieselbe Warnung höchstens einmal je Stunde und Programm, auch über eine gute Abfrage hinweg; die Anmelde-Warnung nennt, was die Karte trägt (`login-hint.ts`); was der Baum entfernt, steht nur nach dem Start auf info; die Aufzeichnung kommt nur in der Bilanzzeile von `object-removal.ts` vor.
24. **Programmzeilen ändern sich nur über `updateRows`** — frisch lesen, ändern, speichern und übernehmen in einem Schritt nacheinander; ein Dialog, dessen Karte sich inzwischen geändert hat oder weg ist, speichert nichts und sagt es.
25. **HTTP 502, 503 und 504 heißen „nicht erreichbar“** — ein Reverse-Proxy vor einem Programm, das nicht läuft; 500 entscheidet jeder Client selbst (JDownloader meldet damit eigene Fehler).
26. **Ob ein neuer Link die Pause eines Programms beendet, entscheidet die Instanz-Einstellung `addResumes`, für alle Programme gleich (krobi 2026-10-22 22:24: eine Einstellung, keine Grundentscheidung; K8 steht im Register unter `struck`)** — Vorgabe aus: die Pause hält, der Link wartet; an: der Manager schickt vor dem `add` ein `resumeAll`. JDownloader startet bei jedem Link von selbst (per API nicht abschaltbar), deshalb hält ihn sein Treiber sofort wieder an, wie er war.
27. **Ein Ausfall zeigt sich nur an der Erreichbarkeit (krobi 2026-10-06 17:55)** — ein nicht erreichbares Programm setzt nur `online` und die drei Erreichbarkeits-Werte unter `info`, alles andere behält seinen letzten Wert, auch in den Summen, und ein unbestätigtes `summary.pauseAll` bleibt unbestätigt; nur Stopp und Start setzen die Summen auf nichts (`idleSummary`).
28. **Eine Antwort, die ihre Form verloren hat, wird ganz abgelehnt (Flotten-Suite C26b)** — Download-Listen und ihre Kennungen gehen durch `answer.ts`, die Kennungsart (Text oder Zahl) legt jeder Treiber fest; eine leere Version behält die letzte; nur ein ausdrückliches Nein des Programms ist eine abgelehnte Anmeldung.
29. **Ein 429 ist ein Ratenlimit (Flotten-Suite D21)** — der HTTP-Client fragt das Programm bis zum Ende von `retry-after` nicht mehr (Sekunden oder HTTP-Datum, ohne 60 s, höchstens 1 h); Fehlschläge in Folge verdoppeln den Abstand bis 120 s, ein länger eingestelltes Intervall bleibt.
30. **Jeder Datenpunkt eines Downloads beginnt mit dem Namen des Downloads (Flottenregel D19, `same-name`)** — `tNameOf` in `i18n.ts`, geschrieben von `writeItemStates` (`tree.ts`); benennt das Programm den Download um, ziehen Kanal und Datenpunkte mit; die Datenpunkte des Programms behalten ihren eigenen Namen.
31. **Jeder Aufruf an eine Gegenstelle, auch aria2s WebSocket-Handshake, wartet auf seinen Platz in den Fenstern aus `api-limits.json`** — wie lange ein Aufruf den Platz hält, steht in `call-budget.ts`; die Plätze überdauern einen Neustart.
32. **Ein µTorrent ohne `getversion` wird auch nach einem Fehlschlag nicht wieder danach gefragt** (nicht wieder: zurücksetzen — der Build fragte dann bei jeder Abfrage).
33. **Während der Prüfung stehen die geprüften Bytes in `downloaded` und `progress`, bei rqbit und Tribler wie bei qBittorrent.**
34. **Ein Programmtyp, der nur weiterreicht, steht in `RETIRED` (`catalog.ts`): kein Gerät, kein Lauf, eine Warnzeile je Start, auf der Karte nur Löschen** (Flood; nicht wieder: zurück in den Katalog — es lädt nicht selbst, D-14).
35. **`speedLimit` und `uploadLimit` tragen kein `states`-Label für 0** (nicht wieder: die 0 liegt im Wertebereich, und admin machte aus dem Zahlenfeld eine Auswahl nur der Zustandswerte).
36. **Ein ladender Download ohne Tempo-Feld zählt mit 0 B/s** (Download Station; keine Aufzeichnung hat einen ohne).
37. **Die Ratio während der Prüfung ist die Zahl des Programms, sobald etwas geladen ist** (rTorrent, Tribler; jede Aufzeichnung hat dabei nichts hochgeladen).
38. **Download Stations `resumeAll` wertet die Codes je Id nicht aus** — ein abgelehnter Task bleibt pausiert, wie ein übersprungener bei aria2 (8db57dc).
39. **Was ein Download zeigt, entscheidet `core/shown.ts` einmal für alle Programme (D-13, krobi 2026-12-23 11:32/11:44)** — Tempo nur, wo etwas fließen kann; Restzeit nur bei `downloading`; Fertig-Zeit nur, wenn er fertig ist; `error` nur bei `failed`, ohne Text des Programms `Unknown`; Ratio `null`, solange nichts geladen ist (Flottenregel „Sonderwert gegen null“), ∞ bleibt −1; das Gesamttempo eines Programms, das selbst keins nennt, ist die Summe dessen, was seine Downloads zeigen (`totalRates`). Ein `map.ts` liefert die Zahlen des Programms und baut keine eigene Regel daneben.
40. **Ein Torrent ohne Metadaten ist `checking`, einer ohne Tempo `waiting` (`loadingStatus`, Regel von qBittorrent), und was in einem pausierten Programm nicht läuft, ist `paused` (`heldStatus`; seedend wird `completed`)** — ein Programm, das seine Wartezeiten selbst nennt (JDownloader, pyLoad, Usenet), gilt beim Wort. Dieselbe Lage heißt überall gleich (K2): Ein NZB holen oder Links auflösen ist `checking`, Prüfen und Entschlüsseln nach dem Laden `postprocessing`.
41. **Eine abgelehnte Einzel-Pause ist kein Fehler, wenn der Download danach steht, ein abgelehntes Fortsetzen keiner, wenn er läuft** — entschieden an einer Stelle (`ProgramRunner.command`), nie im Treiber.
42. **`src/lib/programs/uniform.test.ts` stellt alle Programme in dieselben Lagen und wird rot, sobald eines anders reagiert** — die Lagen spielt `test/helpers/program-world.ts`; was ein Programm nicht kennt, steht als Lage in `CANNOT`, nie als abweichender Erwartungswert.

<!-- core-decisions:begin (generated from the sealed register — change only through the Werkbank) -->

## Core decisions (sealed)

krobi's decisions for this adapter. The register with his verbatim words lives in the locked Werkbank tool tree; a change is a request to the Werkbank, never an edit here. Each guarded rule has a test under `src/decisions/`.

- **D-01** One adapter for every download program; a new program joins as one more driver behind the same interface, the core stays.
- **D-02** All download programs run in the same dl-manager instance, each one a device — not one adapter per downloader (D-01); every download is its own channel with typed single datapoints (status, progress, speed …) usable in Blockly, never a JSON list instead of that subtree.
- **D-03** Where a program is reached locally or through an account with its maker, its dialog switches between the two ways and asks only the fields of the chosen way; through an account the user picks the program's installation from the account's list.
- **D-04** Every download has a datapoint of its own to remove it. Removing takes the download out of the program's list. Whether the files are deleted too is decided in the admin by a switch “Also delete the files when removing”. This question exists generally or for each program on its own. When it is on generally, no single choice is possible; when it is off generally, the choice is made for each program on its own. What is deleted is everything the program loaded to disk for this download: for a finished download the finished files, for an aborted or failed download what was loaded until then. The datapoints are not part of it; the other switch decides those. After the update and on a new installation the switch is off, generally and for every program. This holds for all downloads.
- **D-05** What is the same for all downloads is set once for the whole instance — never per download or per program, except the switch “Also delete the files when removing” of D-04.
- **D-06** Which downloads stand in the object tree is set by a scope (all / without finished / only unfinished; failed ones always stay) and a highest number per program (0–1000, 0 = all, default 100); above it the best ranked stay (running → failed → paused/waiting → queue → seeding → finished, the newest first within a rank); the sums always count everything. At 0 or more than 200 the settings page shows a warning box; when a program actually shows more than 200 downloads in the object tree at runtime, the log warns once per program and start.
- **D-07** Programs are set up as device-manager cards like in the yamaha adapter, not in a table; each dialog shows only the fields of its program; the same program may be added any number of times, only never twice with the same configuration (the same address, or the same My.JDownloader account with the same instance).
- **D-08** The card shows, it controls nothing: no control on the card pauses downloads; pausing goes through the datapoint `paused`, which stays.
- **D-09** The "last" values (last finished, when, last failed, when) stand in a channel `last` of their own below every program and below the summary.
- **D-11** The programs do not live in the object tree but in `programs.json` in the instance's data folder, which every ioBroker backup takes along; password and API key are encrypted with `encrypt()`; neither account nor password appears in the object tree, and so in no object export.
- **D-13** Every decision of dl-manager holds for every download program the adapter drives, today and in future, with the same result for the user. Where a program behaves differently, the adapter adapts only its handling of that program until the result is the same; what cannot be reached that way it does not offer with that program. There is no decision, exception or question of its own for a single program; what the user shall choose becomes a setting in the admin that offers every program the same choice.
- **D-14** The adapter supports only download programs, that is programs that load downloads themselves. What only hands downloads on to other software and loads nothing itself it does not support, whether it is a program of its own or a setting of other software: it cannot be chosen in the admin and gets no device.
- **K1** A download is the unit the user added: a JDownloader or pyLoad package with many files is one channel, likewise a torrent, an NZB job, an aria2 download.
- **K2** One status list for all programs: every download shows the same status whatever the program (queued, downloading, waiting, paused, checking, postprocessing, seeding, completed, failed) — a Blockly script works the same for every program.
- **K3** An unknown raw status of a program becomes "queued" instead of an error; a debug line names the raw value so it can be added.
- **K4** What a program can do decides its datapoints; where a program lacks the global pause, the adapter emulates it: it stops the downloads that run and all that is added or resumed on its own during the pause. On resuming it starts exactly these, also after a restart. What the user stopped stays stopped.
- **K5** After a rejected login the adapter asks the program no more until its card changes; one warning points at the card.

<!-- core-decisions:end -->

## Ein Programm hinzufügen

1. `src/lib/programs/<typ>/` mit `client.ts` (Adresse über `baseUrl`), `map.ts` (Status-Tabelle), `driver.ts`; Zeile in `catalog.ts` (Typ, Name, Familie, Port, Pfad, Anmeldeart, `deletesFiles`), Treiber in `DRIVERS` (`registry.ts`); `remove` mit und ohne `deleteFiles`; was das Programm so nie kann, verneint `removable` mit Grund (`{ never }`; der Datenpunkt fehlt dann) und lehnt `remove` ab; was erst nach dem Verarbeiten geht, sagt `waits`.
2. `driver.test.ts` über `runDriverContract` (`test/helpers/contract.ts`, je Fall `remove` und `removeWithFiles` oder `"refused"`) plus die programmeigenen Fälle. Die versiegelten Wächter D-04, K2 und K3 tragen je Programm eine Zeile (`Record<ProgramType, …>`, tsc nennt die fehlende); eine Nachbildung des Clients brauchen D-04, D-13 (alle sechs Dateien), D-14, K2 und K3, K4 nur bei nachgebildeter Pause — das alles geht als Antrag an die Werkbank (D-04: was Entfernen je Zustand mit und ohne Dateien sendet oder warum der Treiber ablehnt), nie von Hand in `src/decisions/`. Für den Vergleich aller Programme (`uniform.test.ts`) eine Nachbildung in `test/helpers/program-world.ts` und die Zeile in `CANNOT`; eine Abweichung behebt der Treiber.
3. Container-Modul `test/live/programs/<typ>.mjs` + Matrix-Zeile in `.github/workflows/live-programs.yml`; Lauf, dann `test/live/import.mjs` → `test/fixtures/<typ>/<version>/`. Läuft das Programm in keinem Container (Download Station, NZBVortex, Freebox), stammen die Fixtures aus fremden Mitschnitten und der Doku, je Datei `_source.origin`, und `test/fixtures/<typ>/SOURCES.md` nennt Quelle, Commit, Zeile und Lizenz; ersetzt werden nur Kennungen und Geheimnisse. Ein Programm mit Tempo zeichnet den Zustand `transfer` auf (siehe Tests, Fixtures). Mehrere Programme starten als Komma-Liste (`program=a,b`) in EINEM Lauf — die Concurrency-Gruppe je Zweig bricht getrennte Starts ab.
4. Route in `test/fixture-hook.js` + Zeile in `PROGRAM_ROWS` (`test/inventory.js`), Inventar neu erzeugen; `test/unit-values.json` neu erzeugen (lokaler Generator `unit-values-table.py`, Modi `check`/`write`; ein neues Programm bekommt dort seinen Leser und in `cx_items` die Rechnungen seines `map.ts`).
5. Dialog-Hinweis: Schlüssel `hint_<typ>` in `HINT` (`dm-forms.ts`) und Text in allen elf `admin/i18n/*.json` (erzeugt vom lokalen i18n-Quellskript, nie von Hand einzeln); Piktogramm und Dialogfelder folgen dem Katalog. Lässt sich das
   Programm auch über ein Konto beim Hersteller anbinden (D-03): ein zweiter Katalogeintrag mit `login: "account"` und demselben
   `label`; der Wächter d03 findet das Paar selbst und bleibt rot, bis der Dialog zwischen beiden Wegen umschaltet (`storedType`,
   `dialogType`, `OFFERED` und `programForm` kennen heute nur JDownloader).
6. README: Programmliste, Tabelle „Tested with“, Changelog; `docs/<sprache>/README.md` (Programmtabelle, Hinweise),
   `docs/<sprache>/datapoints.md` (je eine Zeile in den beiden Verfügbarkeits-Tabellen, von Hand gegen `datapoints.ts`
   und die Fähigkeiten des Treibers — einen Generator gibt es nicht), `faq.md` bei einer Aufrufer-Sperre;
   `common.desc` (elf Sprachen), `common.keywords` und `package.json`.

## Tests

- **vitest** (`src/**/*.test.ts`): Kern, jeder Treiber gegen den gemeinsamen Vertrag (`test/helpers/contract.ts`) auf
  einem Fixture-Server, My.JDownloader gegen `test/helpers/myjd-server.ts` mit echter Kryptographie; Gerätemanager
  (`device-management.test.ts`) und Dialoge (`dm-forms.test.ts`, Feld-Ausdrücke laufen mit json-configs `return`-Regel,
  `applyDisabledRule` wie im Gerätemanager); `manifest.test.ts` hält `supportedMessages.deviceManager` (ohne ihn kommt
  keine dm-Nachricht an); `i18n.core.test.ts` prüft `tName` gegen das ECHTE adapter-core (`@iobroker/adapter-core/i18n`)
  — `tName` gibt die Werte an adapter-core weiter, das ab 3.5.0 jedes `%s` der Reihe nach füllt;
  die Umzugs-Fälle in `main.test.ts` halten fest, was der Adapter dem Master `datapoint-move.ts` gibt (Schreiben über den
  Objektspeicher, Löschen über `deleteMoved`, Wiederaufnahme vor dem Lesen, Umzug auf ein Manifest-Objekt) und wie Zeile und Programm einen
  Umzug überstehen, der blockiert, offen bleibt oder wirft — jeweils über zwei Starts.
- **Fixtures** `test/fixtures/<typ>/<version>/<zustand>/*.json` — aufgezeichnet von `live-programs.yml` (Container je
  Programm und Version, `test/live/record.mjs`), maskiert und importiert mit `test/live/import.mjs` (`--state <zustand>`
  nimmt nur diesen Zustand). Eine neue Programmversion bekommt ihren eigenen Ordner; wer eine Aufzeichnung ERSETZT, die der
  Hook spielt, erzeugt Inventar und `unit-values.json` neu (neue Kennungen und Zahlen). Tempo belegt nur ein Zustand mit Verkehr: `transfer` — der Recorder schreibt ihn in einer
  Warteschleife, bis die AUFGEZEICHNETE Antwort jedes Tempo, das der Hook spielt, mit mindestens `TRANSFER_MIN` trägt; den
  Upload liefert der Peer-Sidecar `peer()` aus `test/live/lib.mjs` (aria2c lädt `check` über den Tracker des
  Seed-Servers), `TRANSFER_LIMIT_DOWN` hält `big` so lange am Laden. Was ein Programm dafür braucht, steht im Kopf seines
  Recorders.
- **Objekt-Inventar** `test/inventory.js` + `test/fixture-hook.js` (ersetzt `fetch` nur im Adapter-Prozess): jeder
  Programmtyp des Katalogs aus seinen Fixtures, Ergebnis `test/objects.inventory.json`; nur über `werkbank-run.py hand <schrittdatei>` mit
  `Bau :: npm run build` als erster Zeile (der Test baut nicht selbst und misst sonst ein altes `build/`).
  Die Zeilen gehen wie bei 0.2.0 in `native.programs` (als ganzes Objekt geschrieben — `changeAdapterConfig` machte aus der
  Liste ein Objekt mit Zahlenschlüsseln), der Start zieht sie in den Speicher; Passwörter im Abzug maskiert, die
  Aufstiegs-Suite gibt dem gesäten Speicher-Objekt des Vorgängers die Fixture-Geheimnisse zurück (`restoreMaskedSecrets`,
  Werkzeug-Runde 67); jede Suite startet ohne den Datenordner der Instanz (`clearInstanceData`, Vorlage seit Runde 71 —
  der Harness leert pro Suite nur die Datenbank, eine liegengebliebene `programs.json` verdeckte die Übernahme); ab einem
  Vorgänger 0.3.2 trägt kein Abzug die Programme mehr — `seedInstanceData` (Runde 75) schreibt dann den Datenordner, wie ihn
  der Vorgänger 0.5.0 hinterließ: `programs.json` mit IDs, My.JD-Id `dev1` und jedem Geheimnis versiegelt wie vom Master
  `data-file.ts` (mit dem Schlüssel der Testinstallation), dazu `call-budget.json`; sonst richtete der Start die Programme über
  den gesäten Geräten neu ein; `previousNative` gibt die Einstellungen von 0.5.0, `MOVES` nennt die Umzüge seit dem Vorgänger
  (leer: 0.5.0 hat jede Id von heute). Alle drei gelten je Vorgänger und werden vor jedem Release nachgezogen. Ein eigener Test
  steht nie in einer Suite der Flottenvorlage (die Umschaltung auf `test/inventory-core.js` verlöre ihn); was nur die
  committete Bestandsdatei liest, ist ein Unit-Test (Piktogramme, `device-icons.test.ts`).
- **Paket-/Standard-Prüfung** `test/package.js`, `test/standards` (`iobroker-adapter-checks`),
  `test/readable-values.json` (Werte-Prüfung), `test/unit-values.json` (Paket-Regel `unit-value`: je Art eine Zahl der
  gespielten Fixture samt Einheit, im Datenpunkt umgerechnet angekommen; eine berechnete Art — Anteil, Restzeit, Summe,
  Größe × Anteil — nennt statt der Zahl die Rechnung über die aufgezeichneten Zahlen (`computed`, wie ihr `map.ts`
  rechnet) — weicht sie ab, rechnet der Code falsch um, der Fix gehört in den Code); jeder Datenpunkt trägt eine Beschreibung (D08), eine
  `test/self-explaining.json` führt der Adapter nicht (Runde 177).
