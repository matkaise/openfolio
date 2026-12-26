# Openfolio auf dem NAS

Jeder Merge auf `master` baut nach grüner Prüfung ein Image (`ghcr.io/matkaise/openfolio:latest`, dazu `sha-…` je Commit). Neue Version holen:

```bash
docker compose pull && docker compose up -d
```

Das kann auch ein Watchtower auf dem NAS übernehmen.

## Installation

`deploy/docker-compose.yml`, `deploy/Caddyfile` und `deploy/.env.example` (als `.env`, Werte anpassen) in einen Ordner auf dem NAS legen, dann:

```bash
docker compose up -d
```

Danach läuft die App unter `https://<OPENFOLIO_IP>:<OPENFOLIO_PORT>`.

## Speicher

Im Image liegen die Projekte in einer SQLite-Datenbank auf dem Server (`OPENFOLIO_DB`, Standard `/data/openfolio.db`, Volume `data`). Die App speichert jede Änderung sofort. Mehrere Geräte und Agenten können gleichzeitig arbeiten: Übertragen werden nur die geänderten Einträge, und Änderungen der anderen erscheinen nach wenigen Sekunden.

- Bestehende Projekte: auf der Startseite **Projektdatei übernehmen** wählen. Die Datei bleibt unverändert, danach gilt der Stand in der Datenbank.
- Kopie als Datei: **Einstellungen → Projektdatei**.
- Zugangsdaten von Brokern kommen nie in die Datenbank. Sie gelten nur, bis die Seite geschlossen wird.
- Kurse und Wechselkurse holt der Server alle 6 Stunden, auch wenn niemand die App offen hat.
- Datensicherung: `openfolio.db` gehört hinein. Kopie im laufenden Betrieb mit `sqlite3 openfolio.db ".backup kopie.db"`.

Ohne `OPENFOLIO_DB` (lokaler Start mit `npm run dev`) bleibt es bei `.openfolio`-Dateien auf dem eigenen Rechner.

## KI-Agenten

Unter `/mcp` läuft ein MCP-Server (Streamable HTTP). Agenten können damit alles lesen und ändern, was auch in der App geht: Übersicht, Positionen, Dividenden und Risiko auswerten, Buchungen erfassen und ändern, Broker-Dateien einlesen, Wertpapiere, Depots und Einstellungen pflegen. Jeder Aufruf, der etwas ändert, wird protokolliert und lässt sich in den Einstellungen oder mit `undo_change` zurücknehmen.

Der Zugang ist aus, bis in der `.env` ein `OPENFOLIO_AGENT_TOKEN` mit mindestens 32 Zeichen steht. Das Token kennt nur der Proxy davor, nie ein Agent:

```
Agent → Cloudflare Access (Anmeldung) → Portal → Tunnel → Portal-Proxy → http://openfolio-origin:3000/mcp
```

Der Portal-Proxy hängt im Netz `openfolio_portal` und schickt `Authorization: Bearer <Token>` mit. Caddy liefert `/mcp` im Heimnetz nicht aus.

## Zertifikat

Ohne HTTPS sperrt der Browser Funktionen, die Openfolio braucht. Caddy stellt das Zertifikat selbst aus, darum warnt der Browser beim ersten Besuch. Wer das Stammzertifikat als vertrauenswürdig importiert, sieht keine Warnung mehr:

```bash
docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt .
```

## Sicherheit

Die App hat keine Anmeldung: Wer den Port erreicht, sieht und ändert die Projekte. Er gehört nur ins Heimnetz oder VPN, nicht ins Internet und nicht in einen Tunnel. Von außen führt der Weg nur über `/mcp` hinter Cloudflare Access.

## Ältere Version

In der `docker-compose.yml` statt `latest` ein `sha-…`-Tag eintragen und `docker compose up -d` ausführen.
