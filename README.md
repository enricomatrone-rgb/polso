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

## Età biologica

Stima trasparente, non la formula di WHOOP (che non è pubblica) e non un dato medico.
Base: età di forma fisica, cioè l'età in cui il VO2max mediano del proprio sesso è uguale al proprio
(percentili 50° FRIEND, Kaminsky et al., Mayo Clin Proc 2015, tabella 3). Il VO2max è stimato con
15,3 × FCmax / FCriposo (Uth et al. 2004) e il suo peso è limitato a ±10 anni. A questo si aggiungono
aggiustamenti limitati per HRV, ore e regolarità del sonno e minuti di attività (OMS 2020).
Codice in `js/bioage.js`.

## Scarico automatico

All'apertura (e quando la pagina torna in primo piano) Polso prova a ricollegarsi al bracciale già
autorizzato con `navigator.bluetooth.getDevices()`. Se il browser non lo consente, mostra un banner
con un solo tasto "Collega e scarica". Lo scarico in sottofondo con la pagina chiusa non è possibile
per un'app web su iPhone.

## Licenza e crediti

Il protocollo Bluetooth e parte delle elaborazioni sono derivati da
[OpenStrap](https://github.com/OpenStrap) (protocol ed edge), distribuiti con licenza
GNU AGPL-3.0. Per questo anche Polso è distribuito con licenza AGPL-3.0 (vedi `LICENSE`):
se pubblichi una versione modificata, devi renderne disponibile il codice sorgente.

Polso non è affiliato, approvato o supportato da WHOOP, Inc. né da OpenStrap.
"WHOOP" è un marchio dei rispettivi proprietari ed è citato solo per indicare il
dispositivo compatibile.
