# Migrazioni locali per emissioni PDF

Questa cartella contiene evoluzioni additive per il solo stack Supabase locale isolato. Non è collegata alle migrazioni legacy in `supabase/migrations` e non viene applicata automaticamente dalla Supabase CLI.

## Ordine locale

1. `20261127_preventivo_emission_ledger.sql` crea il ledger, le funzioni di prenotazione/chiusura e i privilegi minimi.
2. `20261127_preventivo_emission_snapshot_recovery.sql` aggiorna il ledger già applicato durante la stessa fase e sostituisce le funzioni con la versione che conserva il payload immutabile prima del rendering. Su uno stack locale nuovo è applicabile dopo il primo file.

Nel database locale Fase 01.3R il primo file è già stato applicato e il secondo è stato applicato in transazione. Non riapplicare il primo file su quello stack.

## Runner isolati

- `apply-emission-ledger-isolated.ps1 -Apply` era il runner one-shot iniziale; non riutilizzarlo sullo stack corrente.
- `apply-emission-snapshot-upgrade-isolated.ps1 -Apply` è il runner one-shot per l'upgrade.
- Entrambi rifiutano un project ID diverso, metadati di collegamento remoto e qualunque binding diverso da `127.0.0.1:56322` / `::1:56322`. Usano `psql` con transazione, stop al primo errore e password solo nell'ambiente del processo.

I runner non sono una procedura di deploy. Per un futuro ambiente pulito, prima applicare e verificare in locale entrambe le SQL in ordine, poi predisporre una procedura di migrazione indipendente con nuova revisione.

## Rollback

Non esiste un down migration automatizzato: eliminare il ledger o gli snapshot cancellerebbe la tracciabilità dei numeri riservati. In caso di problema si può bloccare il percorso v2 lato codice e conservare schema e dati locali per analisi; i numeri prenotati restano registrati e non vengono riciclati. Qualsiasi rollback SQL che elimini o riapra emissioni richiede una revisione esplicita.

Le patch non devono essere applicate a production senza audit e autorizzazione separati.

## Fondamenta SaaS 02.1

`20261127_saas_foundation.sql` è indipendente dalle migrazioni PDF e richiede lo schema Auth fornito dallo stack Supabase. È stata applicata una volta in transazione al database isolato `previcloud-fase-013r-isolated`. Prima di applicarla a un nuovo ambiente locale verificare che il workdir non sia collegato a un progetto remoto, il container appartenga al progetto locale previsto, PostgreSQL sia pubblicato solo su loopback e lo schema `previcloud_saas` non esista. Usare `psql -X` con `ON_ERROR_STOP` e una singola transazione. Nessun collegamento automatico a Supabase CLI o al runtime.

Il backend può accedere alle due RPC trial come `service_role`. Le tabelle referral non espongono scrittori applicativi. La procedura di cancellazione account e la conservazione dello storico referral devono essere progettate prima di abilitare attribuzioni reali.

## Customer e Checkout Billing 02.3F

`20261127_billing_customer_checkout_local.sql` è applicata sul solo stack locale dopo la 02.3. Le tabelle e le RPC sono private, riservate al servizio. Il lease impedisce concorrenti sullo stesso tentativo e il vincolo unico impedisce un secondo tentativo aperto. Dopo una interruzione si riusano le chiavi Customer e Checkout. Un tentativo incompleto oltre 23 ore richiede riconciliazione manuale per evitare di ripetere una chiamata dopo la finestra di conservazione delle chiavi Stripe.

Con `PC_ENVIRONMENT=local-test`, `PC_ENABLE_LOCAL_SAAS=true`, `PC_BILLING_PROVIDER=mock` e `PC_BILLING_RETURN_ORIGIN=http://127.0.0.1:3000` sono disponibili `POST /api/saas/billing/checkout` e `POST /api/saas/billing/portal`. Il mock è solo per collaudo e le sue URL locali non corrispondono a pagamenti. La modalità `stripe-test` richiede chiave test e due Price ID configurati; non è stata collaudata con Stripe. Non è previsto il rilascio finché webhook e riconciliazione non saranno completati.

Per collaudo SQL sullo stack isolato usare `test/saasFoundation.local.psql`, che include una propria transazione e annulla i soli dati della prova. Eseguire la logica Node con `node --test test/saasEntitlement.test.js`.

## Trial operativo 02.2

Applicare `20261127_saas_trial_operational.sql` una sola volta dopo la 02.1, con lo stesso controllo del target e in una transazione. Le policy restrittive diventano attive immediatamente sullo stack locale. Il backend espone la nuova integrazione con `PC_ENVIRONMENT=local-test` e `PC_ENABLE_LOCAL_SAAS=true`. Le configurazioni di build mobile usano gli stessi flag, desktop usa i prefissi `VITE_`, web usa `NEXT_PUBLIC_`. Per l'esecuzione usare endpoint di loopback e credenziali locali. I documenti restituiti dalle API sono di collaudo.

Il runner `tools/run-emission-tests-isolated.ps1` con `PC_ENABLE_LOCAL_SAAS=true` esegue le regressioni PDF con il gate attivo e prove HTTP/PostgREST con nuovi account sintetici. I controlli SQL della Fase 02.1 documentano lo stato precedente alla 02.2, quando `service_role` poteva ancora chiamare direttamente `saas_start_trial`. In 02.2 il percorso di mutazione autorizzato è `saas_accept_and_start_trial`.

## Billing e concessioni 02.3

Applicare `20261127_saas_billing_local.sql` una sola volta dopo la 02.2, sul solo stack isolato, con `ON_ERROR_STOP` e una singola transazione. La funzione SQL `saas_effective_access` serve Express e RLS. I test con i flag locali coprono anche eventi simulati e API amministrative.

La RPC di ingresso accetta esclusivamente eventi sintetici inviati dal ruolo di servizio. Non è un webhook e le righe non sono prove di pagamento. La revisione è una sequenza della proiezione riconciliata, quindi i futuri adapter devono verificarla prima di scrivere. Il pannello web esistente espone la sezione SaaS con i flag locali. La motivazione di una concessione deve descrivere la decisione senza contenere dati personali o credenziali.

## Worker persistente Billing 02.3J

`20261127_billing_worker_operations_local.sql` e `20261128_billing_worker_diagnostic_codes_local.sql` sono migrazioni additive locali successive a inbox, lease e riconciliazione. Il worker autonomo è `node tools/stripe-billing-worker.js`; non importa Express e, intenzionalmente, rifiuta qualsiasi configurazione diversa da `PC_ENVIRONMENT=local-test`, progetto `previcloud-fase-013r-isolated` e API `http://127.0.0.1:56321`. Il mock provider legge fixture JSON sintetiche da un percorso fuori dal repository; l'adapter Stripe disponibile in questa fase accetta soltanto la configurazione Stripe test.

Usare `pwsh -NoProfile -File tools/run-stripe-billing-worker-local.ps1` per il test integrato di crash e concorrenza. `-WebhookOnly` avvia `server.js` locale e verifica il path HTTP effettivo con un evento sintetico. Lo script verifica Docker, il project ID, i binding loopback e il target mostrato dalla CLI, senza stampare chiavi. Il test crash usa un evento nuovo, termina davvero il processo dopo l'acquisizione del lease, attende la scadenza naturale di due minuti e riavvia due processi concorrenti. Le fixture/eventi sintetici rimangono nel database locale; non rimuoverli per ripulire il test.

Il webhook risponde HTTP 202 solo dopo che l'RPC inbox ha restituito `stored` o `duplicate`; senza writer o con errore di persistenza risponde 503. Firma non valida ed evento live sono rifiutati. Errori provider temporanei usano la funzione di retry e backoff esistente. Errori permanenti `unverified`, `unmapped`, `conflict` e `invalid` sono lasciati in stato `failed` con `next_attempt_at=infinity`; il payload e l'evento non vengono cancellati. `--status <event-id>` legge solo metadati diagnostici. La riapertura richiede una revisione esplicita: `--requeue <event-id> <codice-atteso> operator-reviewed`.

Questo entrypoint non è ancora distribuibile su Railway: la verifica provider e i prezzi sono deliberatamente vincolati alla modalità test/`livemode=false`. Il futuro servizio Railway separato potrà eseguire lo stesso entrypoint come processo continuo, ma prima servono modalità live esplicita, migrazioni di produzione approvate, segreti Billing isolati da Connect, supervisione/alerting e prova di rilascio controllata. Nessuna configurazione Railway è stata modificata.

## Recovery Stripe Billing API-only 02.3O

`20261128_billing_api_recovery_audit_local.sql` è stata applicata solo allo stack isolato Fase 01.3R. Aggiunge provenienza `webhook`/`api_recovery`, identificativi recovery e audit operation/outcome. Le righe preesistenti restano con sorgente NULL. L'RPC `billing_test_store_recovery_event` è riservata a service_role; i trigger sincronizzano stato e provenienza nella riconciliazione. Non applicare alle migrazioni remote o di production.

Il runner `tools/stripe-billing-recover-test-event.js` opera in DRY RUN di default e accetta soltanto gli ID esplicitamente allowlisted. DRY RUN consulta Stripe test e il mapping locale, scrive il report sotto `%LOCALAPPDATA%\PreviCloud\Fase-02.3O-recovery-preparation\dry-runs` e non modifica inbox, contratti o entitlement. L'eventuale `--apply` richiede una seconda approvazione locale legata all'ID evento esatto; non eseguire senza autorizzazione separata. In apply il runner persiste un solo evento via RPC e avvia il worker esclusivamente su quell'ID.

**Nota di verifica finale 02.3O:** il runner controlla anche la fattura autorizzata esatta: EUR 399 pagati, saldo residuo zero, customer/subscription attesi, status `paid`, `paid=true`, `paid_out_of_band=false`, `livemode=false`. Il DRY RUN finale dell'evento `invoice.paid` ha superato questi controlli; rimane senza scritture.

## Grace rinnovi falliti 02.3U — solo stack locale

Applicare in sequenza, dopo le migrazioni Billing e senza usare `supabase db reset`:

1. `20261128_saas_billing_grace_72h_local.sql` aggiunge marker pagamento e finestra fissa di 72 ore, aggiorna la proiezione condivisa da Express/RLS e introduce la RPC di riconciliazione con timestamp evento. Il vecchio overload RPC è revocato al service_role.
2. `20261128_saas_simulated_event_insert_compat_local.sql` conserva il percorso mock già presente con INSERT esplicito sulle colonne e non qualifica fixture simulate come pagamento riuscito.
3. `20261128_saas_billing_grace_exclude_mock_history_local.sql` rimuove i marker creati dal backfill iniziale per contratti mock-only che non hanno riconciliazione verificata associata; conserva contratti, inbox, audit ed eventi.

Runner locali con controlli project ID, assenza di link remoto e binding loopback:

- `tools/apply-billing-grace-local.ps1`
- `tools/apply-billing-grace-simulation-compat-local.ps1`
- `tools/apply-billing-grace-exclude-mock-local.ps1`

Il grace parte dal timestamp `created` dell'evento verificato dal provider, resta immutabile sui retry e termina a `start + 72 hours`. `saas_effective_access` legge l'orologio DB ad ogni chiamata; non serve un webhook di scadenza. Il primo pagamento fallito senza marker `first_paid_at` resta `past_due` senza accesso a pagamento. Per un rinnovo AI in grace il piano originale rimane AI, `can_write=true`, `can_ai=false`; alla scadenza entrambi diventano false, mentre le letture autorizzate di preventivi/PDF restano soggette alle policy di proprietà già esistenti. Un esito paid verificato azzera i campi grace e ripristina il piano corrente validato.

Test: `node --test test/saasEntitlement.test.js test/stripeBillingWorkerPath.test.js test/stripeBillingReconcile.test.js test/stripeBillingIgnoredEvents.test.js`; suite locale `node --test test/preventivoEmissione.local.test.js`; prova SQL temporale `test/saasBillingGrace.local.psql` eseguita in transazione e rollback. Questi script non sono procedure production.
