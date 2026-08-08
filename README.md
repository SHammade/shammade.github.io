# BreezeGrid Planer (lokale PWA)

Lokaler, offline-faehiger Planer fuer Festival-Campingplaetze. Angelehnt an
das Datenmodell von [breeze-plotter](https://github.com/SHammade/breeze-plotter)
(Parzellen, Elemente, Prioritaeten, Cluster, Wege, Statistik).

Reine Client-Anwendung: HTML/CSS/JS ohne Build-Schritt, ohne Backend, ohne
externe Abhaengigkeiten (kein CDN). Daten werden lokal im Browser
(localStorage) gespeichert.

## Lokal starten

Manifest und Service Worker benoetigen `http://`/`https://`, nicht `file://`.
Deshalb kurz lokal servieren, z. B.:

```bash
cd camp-planner
python3 -m http.server 8080
# dann im Browser: http://localhost:8080
```

Oder mit Node:

```bash
npx serve camp-planner -l 8080
```

Fuer den Zugriff vom Handy im selben WLAN die IP des Rechners statt
`localhost` verwenden, z. B. `http://192.168.x.x:8080`.

## Als App auf Android installieren

1. Seite in Chrome auf dem Android-Geraet oeffnen.
2. Menu (drei Punkte) -> "App installieren" bzw. "Zum Startbildschirm
   hinzufuegen".
3. Danach oeffnet sich die App im Standalone-Modus (ohne Browserleiste)
   und funktioniert komplett offline, da alle Dateien vom Service Worker
   zwischengespeichert werden.

## Funktionsumfang

- Grid-Editor fuer Parzellen (eigene Flaeche / gesperrte Flaeche)
- Element-Bibliothek (Zelt, Camper, Auto, Pavillon) mit freien Massen,
  Prioritaet, Gruppe, Clearance
- Drag-and-Drop-Platzierung mit Kollisions- und Grenzpruefung
- Auto-Platzierung (Heuristik: Fahrzeuge/Zufahrt zuerst, Pavillon-Cluster,
  danach nach Prioritaet, reproduzierbar per Seed)
- Regelpruefung (Ueberlappung, ausserhalb der Parzelle, Cluster-Zusammenhalt,
  Zufahrt fuer Fahrzeuge)
- Wege/Zufahrten als eigene Rechtecke
- Statistik-Dashboard (Flaechen, Auslastung, platziert/unplatziert)
- Bericht pro Element
- Import/Export im BreezeGrid-JSON-Schema, CSV-Export (parcels/elements),
  SVG- und PNG-Export des Plans
- Mehrere Projekte lokal verwaltbar (Neu/Umbenennen/Loeschen)

## Hinweis zur Auto-Platzierung

Die Platzierungslogik ist eine vereinfachte, im Browser laufende Heuristik
und keine 1:1-Portierung des Python-Algorithmus aus `planning_controller.py`.
Sie verfolgt dieselben Grundprinzipien (Prioritaet, Cluster, Randanbindung),
kann aber bei komplexen Faellen andere Ergebnisse liefern als das
Python-Original. Manuell verschobene Elemente werden bei einer erneuten
Auto-Platzierung nicht mehr verschoben (als Fixpunkt behandelt).

## Dateistruktur

```
camp-planner/
  index.html
  style.css
  app.js
  manifest.webmanifest
  sw.js
  icons/icon.svg
  README.md
```
