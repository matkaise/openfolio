# Openfolio auf dem NAS

Jeder Merge auf `master` baut nach grüner Prüfung ein Image (`ghcr.io/matkaise/openfolio:latest`, dazu `sha-…` je Commit). Auf dem NAS sucht der Container `updater` alle 5 Minuten danach und tauscht nur `web` aus. Projekte bleiben auf dem eigenen Rechner: Der Server speichert keine Portfoliodaten.

## Installation

`deploy/docker-compose.yml`, `deploy/Caddyfile` und `deploy/.env.example` (als `.env`, Werte anpassen) in einen Ordner auf dem NAS legen, dann:

```bash
docker compose up -d
```

Danach läuft die App unter `https://<OPENFOLIO_IP>:<OPENFOLIO_PORT>`.

## Zertifikat

Ohne HTTPS sperrt der Browser den Dateizugriff. Caddy stellt das Zertifikat selbst aus, darum warnt der Browser beim ersten Besuch. Wer das Stammzertifikat als vertrauenswürdig importiert, sieht keine Warnung mehr:

```bash
docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt .
```

## Sicherheit

Openfolio hat keine Anmeldung. Der Port gehört nur ins Heimnetz oder VPN, nicht ins Internet.

## Ältere Version

In der `docker-compose.yml` statt `latest` ein `sha-…`-Tag eintragen und `docker compose up -d` ausführen. Mit festem Tag gibt es keine Updates.
