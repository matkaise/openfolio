# Openfolio

Lokaler Portfolio-Tracker: Depots, Dividenden und Performance aus Broker-Exporten (DEGIRO/flatex, Interactive Brokers als Flex-XML, Swissquote, Trade Republic, Trading 212, XTB, Saxo, Schwab, Revolut, eToro, Freetrade, InvestEngine, Avanza, Directa, Disnat, Finpension, Scalable Capital, flatex, ING Deutschland, comdirect, DKB, Consorsbank, Yuh, Wealthsimple, Hargreaves Lansdown, Questrade, Robinhood und Fidelity-Bestätigungen als PDF, Zerodha als CSV, generische CSV), ohne Cloud. Projekte werden als `.openfolio`-Datei auf dem eigenen Rechner gespeichert, auf Wunsch mit Passwort verschlüsselt (AES-256-GCM). Auf einem Server (NAS) liegen sie in einer Datenbank, und KI-Agenten können per MCP lesend und schreibend darauf zugreifen.

## Entwicklung

Voraussetzung: Node.js ≥ 20 (siehe `.nvmrc`).

```bash
npm ci
npm run dev      # http://localhost:3000
```

Vor jedem Pull Request (läuft auch in der CI):

```bash
npm run lint && npx tsc --noEmit && npm test && npm run build
```

## Betrieb auf dem NAS

Merges auf `master` veröffentlichen ein Docker-Image. Installation, Datenbank und Zugang für KI-Agenten: siehe `docs/deployment.md`.

## Aufbau

- `src/lib/domain/` – reine Rechenlogik ohne React (Wechselkurse, Ledger). Berechnungen gehören hierher, nicht in Komponenten.
- `src/lib/csvParser.ts`, `src/lib/importMerge.ts` – Import und Deduplizierung.
- `src/lib/importers/` – Broker-Dateiimporte (Registry, Formaterkennung, Importbericht); Stand und Quellen in `docs/broker-imports.md`.
- `src/lib/projectPersistence.ts`, `src/lib/projectCrypto.ts` – Projektdatei (SQLite) und Verschlüsselung.
- `src/app/api/` – lokale API-Routen (ECB-Kurse, Yahoo Finance, Ticker-Suche, Projekte im Server-Modus).
- `src/server/` – Server-Modus: SQLite-Datenbank, Zugriffsregeln, Kursaktualisierung und MCP-Werkzeuge (`src/app/mcp/`).
- `src/lib/sync/` – Abgleich geänderter Einträge zwischen Browser und Datenbank.
- `src/lib/i18n/` – Oberfläche auf Deutsch und Englisch. Texte stehen in `messages/de.ts` (Quelle) und `messages/en.ts`; Komponenten lesen sie mit `useT()`, Code außerhalb von React mit `getT()`. Die Sprache folgt dem Browser und lässt sich unter Einstellungen → Darstellung festlegen. Ein Test schlägt fehl, wenn deutscher Text direkt in Komponenten steht.

## Datenschutz

Keine echten Broker-Exporte ins Repository legen. `*.csv`, `*.openfolio` und `*.sqlite*` sind ignoriert; Testdaten liegen synthetisch unter `src/lib/__tests__/fixtures/`.
