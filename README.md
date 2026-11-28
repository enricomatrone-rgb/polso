# Polso

Web app personale che legge i dati da un bracciale WHOOP 4.0 via Web Bluetooth,
li salva solo sul dispositivo (IndexedDB) e calcola sonno, HRV, battito a riposo,
recupero e sforzo con formule pubbliche.

- Nessun server, nessun account, nessun invio di dati.
- Su iPhone va aperta nel browser **Bluefy** (Safari non supporta il Bluetooth nelle pagine web).
- I punteggi sono stime: le formule ufficiali WHOOP non sono pubbliche. Non è un dispositivo medico.

## Struttura

| File | Contenuto |
|---|---|
| `index.html`, `css/app.css` | Interfaccia |
| `js/protocol.js` | Protocollo Bluetooth WHOOP 4.0: pacchetti, CRC, comandi, record al secondo |
| `js/ble.js` | Connessione Web Bluetooth e scarico dello storico |
| `js/db.js` | Archivio locale IndexedDB, backup e ripristino |
| `js/metrics.js` | Calcolo di sonno, HRV, recupero, sforzo, respirazione, calorie |
| `js/importcsv.js`, `js/unzip.js` | Import dell'export ufficiale WHOOP (CSV o zip) |
| `js/charts.js` | Grafici SVG |
| `js/app.js` | Logica delle schermate |

## Uso in locale

Web Bluetooth richiede HTTPS oppure `localhost`:

```bash
python3 -m http.server 8080
```

poi apri `http://localhost:8080` in Chrome.

## Licenza e crediti

Il protocollo Bluetooth e parte delle elaborazioni sono derivati da
[OpenStrap](https://github.com/OpenStrap) (protocol ed edge), distribuiti con licenza
GNU AGPL-3.0. Per questo anche Polso è distribuito con licenza AGPL-3.0 (vedi `LICENSE`):
se pubblichi una versione modificata, devi renderne disponibile il codice sorgente.

Polso non è affiliato, approvato o supportato da WHOOP, Inc. né da OpenStrap.
"WHOOP" è un marchio dei rispettivi proprietari ed è citato solo per indicare il
dispositivo compatibile.
