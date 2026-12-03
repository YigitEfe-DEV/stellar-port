# Stellar Port — Kişi 1 Teknik Roadmap

**Rol:** Core Backend & Protocol Compatibility Engineer  
**Süre:** 16 hafta (4 ay) · **Ekip:** 3 kişi · **Durum:** Önerilen geliştirme planı  
**Ürün tezi:** Horizon kullanan uygulamaların doğrulanabilir, geri alınabilir ve sonunda Port'tan bağımsız bir RPC geçişi yapmasını sağlamak.  
**Slogan:** Drop-in today. RPC-native tomorrow.

> Bu plan, yüklenen `forgereadme.md` ve `Pasted text.txt` fizibilite raporuna dayanır. Mevcut kaynak kod, CI, ekip yetkinliği, RPC sağlayıcısı ve pilot müşteri doğrulanmış değildir. Aşağıdaki mimari, süreler ve eşikler öneridir; mevcut ürün özellikleri veya grant taahhütleri değildir.

## 1. Üç kişilik ekip sınırları

| Kişi | Ana sorumluluk | Teslimat |
|---|---|---|
| **Kişi 1 (bu dosya)** | RPC adapter, veri normalizasyonu, REST/HAL, ödeme akışı ve SSE backend | Çalışan Horizon-compatible runtime |
| Kişi 2 | Shadow Mode, bağımsız Parity Engine, golden corpus, codemod ve Exit Plan | Geçiş doğrulama ve otomasyon araçları |
| Kişi 3 | Dashboard, deployment, observability, pilot entegrasyon, dokümantasyon ve SCF koordinasyonu | Kullanılabilir ürün, pilot ve dağıtım |

Kişi 1, Kişi 2'nin test oracle'ını veya Kişi 3'ün dashboard'unu baştan yazmaz. Kişi 1 kendi birim/entegrasyon testlerinden sorumludur; Kişi 2 bağımsız doğrulama sağlar. Kişi 3 altyapıyı işletir; Kişi 1 runtime'ın operasyonel davranışını tanımlar.

## 2. MVP kapsamı ve kapsam dışı

### Hedeflenen uyumluluk profili: Payments / Wallet (sınırlı)

- `GET /` — root ve capability bilgisi.
- `GET /accounts/{id}` — account state; gerekli join'ler için doğrulanmış veri sağlayıcı veya materialized view. Eksik trustline bilgisi boş liste gibi gösterilmez.
- `GET /ledgers`, `GET /ledgers/{sequence}` — erişilebilir ledger aralığı ve doğrulanmış alanlar.
- `GET /transactions`, `GET /transactions/{hash}` — tarihsel kapsam sağlayıcıya bağlı.
- `GET /payments`, `GET /accounts/{id}/payments` — desteklenen klasik ödeme kayıtları; SSE aynı sözleşmenin akış modu.
- `POST /transactions` — imzalı envelope forward etme; ayrı güvenlik ve parity kapısından sonra açılır. Port imzalamaz, private key tutmaz.
- HAL links, paging, ordering, error mapping, SSE cursor/reconnect/backfill.
- CAP-67 normalized asset movement için ayrı opt-in extended feed; klasik Horizon `/payments` ile Soroban hareketleri zorla eşit kabul edilmez.

### V1 dışında

Tam Horizon klonu; tüm offers, trades, effects, liquidity pools, claimable balance indeksleri; custody; LLM ile finansal veri eşleme; sıfırdan global full-history indexer; otomatik production cutover; doğrulanmamış SDK sürümleri için garanti.

### Öncelik ve kapsam azaltma

P0: RPC capability, payments read/SSE, parity contract. P1: transactions, ledgers, account profile. P2: submission ve ek SDK sürümleri. P0 başarısızsa yeni endpoint eklenmez. Account/trustline backend bulunamazsa endpoint yalnız doğrulanmış alt profilde açılır; bu eksiklik grant/pilot raporunda açıkça belirtilir. P2 güvenli biçimde tamamlanamazsa read-only MVP yayınlanır.

## 3. Teknik mimari (öneri)

```mermaid
flowchart TD
    A[Legacy Horizon SDK] --> B[HTTP / SSE runtime]
    B --> C[Horizon compatibility semantics]
    C --> D[RPC adapter v1 / v2]
    C --> E[History and account data adapter]
    D --> F[Stellar RPC]
    E --> G[Verified indexer or bounded materialized views]
    D --> H[Event normalization]
    H --> I[Durable stream store and checkpoints]
    I --> B
    B --> J[Metrics and structured errors]
    B --> K[Person 2 independent parity harness]
```

### Önerilen teknoloji

Node.js LTS + TypeScript strict, Fastify, resmi Stellar SDK/XDR decoder (sürüm sabitlenmiş), PostgreSQL (yerel test için container), Vitest, JSON Schema/OpenAPI, OpenTelemetry/Prometheus. Paket yöneticisi ve monorepo standardı ekipçe ilk hafta sabitlenir. RPC v2 desteği sadece erişilebilir ve test edilmiş metotlar için ilan edilir.

### Önerilen repo yapısı (mevcut repo ile uzlaştırılacak)

```text
packages/port/
  src/
    rpc/             # transports, capabilities, v1/v2 adapters
    providers/       # account/history interfaces and adapters
    xdr/             # parsing, numeric conversions
    semantics/       # Horizon records, HAL, cursors, errors
    routes/          # endpoint controllers
    payments/        # classification, normalization, persistence
    stream/          # SSE replay, live tail, checkpoint
    submission/      # signed envelope submission, status mapping
    observability/   # structured logs, health, metrics
  migrations/        # durable store schema
  test/              # unit and integration fixtures
  contracts/         # schemas, supported profile manifest
  docs/              # endpoint matrix, ADRs, runbooks
```

### Ortak interface sözleşmeleri (taslak)

```ts
interface RpcCapabilities {
  network: string;
  version: string;
  methods: readonly string[];
  earliestLedger?: number;
  latestLedger?: number;
  classicEvents: 'verified' | 'unsupported' | 'unknown';
}
interface LedgerWindow { from: number; to: number }
interface HistoryProvider {
  coverage(): Promise<LedgerWindow | null>;
  // Endpoint-specific methods defined in week 2; no implicit completeness.
}
interface MovementId {
  network: string;
  ledger: number;
  transactionHash: string;
  operationIndex: number | null;
  eventIndex: number | null;
}
```

Kimlik yapısı kaynak API'lerin sunduğu gerçek indekslere göre doğrulanır. Kaynaklar arası duplicate tespiti için bu taslağın tek başına yeterli olduğu varsayılmaz. Para miktarları floating point ile tutulmaz; asset türüne özgü precision korunur. Cursor opaque string olarak taşınır; JS `Number` ile çevrilmez.

## 4. Haftalık çalışma planı

Her hafta yaklaşık 5 iş günü varsayılır. Pazartesi kapsam/bağımlılık, Salı–Perşembe geliştirme, Cuma test/demo/PR review. Kişi 1 haftalık PR, test çıktısı, kısa teknik karar notu ve takip eden haftaya kalan riskleri teslim eder.

### Hafta 01 — Discovery, API contract ve PoC hazırlığı
**Hedef:** Rakip/roadmap riski nedeniyle yanlış altyapıyı inşa etmeye başlamamak.

- [ ] Mevcut `packages/port` kodunu ve testleri envanterle; çalışan ve yalnız README'de bulunan özellikleri ayır.
- [ ] Horizon migration rehberi, RPC metotları, CAP-67 ve RPC v2 durumunu kaynak tarihleriyle kaydet.
- [ ] Endpoint başına method, params, response fields, sort, filter, pagination, errors ve data dependencies tablosu çıkar.
- [ ] Üç örnek Stellar kod tabanında endpoint kullanım envanteri için Kişi 2 ile ortak format belirle.
- [ ] Testnet Horizon/RPC bağlantısı, Node/SDK sürüm sabitleme, CI lint/typecheck/unit test kur.
- [ ] ADR-001: Horizon klonu değil, sınırlı compatibility profili; ADR-002: deterministik finansal semantik.

**Teslimat:** `docs/endpoint-matrix.md`, `docs/adr/`, çalışan repo iskeleti, örnek Horizon response fixtures.

**Kabul:** Her P0/P1 endpoint için veri kaynağı ve bilinen uyumsuzluk belirlenmiş; bilinmeyenler açıkça işaretlenmiş; CI temiz bir checkout'ta çalışıyor.

**Bağımlılık:** Kişi 2 pilot repo analizi; Kişi 3 testnet erişimi ve müşteri görüşmesi planı.

### Hafta 02 — RPC capability adapter ve iki haftalık PoC
**Hedef:** Horizon SDK ile gerçek Horizon upstream'i olmadan basit read akışını göstermek.

- [ ] RPC transport: timeout, bounded retry/backoff (yalnız güvenli read çağrılarında), concurrency, cancellation.
- [ ] Network identity, method availability, retention ve ledger range tespiti; unknown durumunu ayrı tut.
- [ ] v1/v2 method ve paging davranışını adapter arkasında ayır; v2'yi test edilmediyse experimental olarak işaretle.
- [ ] `GET /` ve tek transaction lookup veya doğrulanmış ledger lookup PoC endpoint'i.
- [ ] Gerçek Horizon SDK client'ının base URL'sini değiştirerek testnet demo yap.
- [ ] Test: network mismatch, upstream timeout, unavailable method, malformed response, pruned ledger.

**Teslimat:** RPC adapter, capability manifest, testnet demo script ve README komutu.

**Kabul:** SDK değiştirilmeden seçilen read çağrısı geçiyor; Port runtime gerçek Horizon'a proxy etmiyor; bilinmeyen capability desteklenmiş görünmüyor. Kişi 2 ilk bağımsız karşılaştırmayı yapıyor.

**Gate A:** Kişi 3 ile en az iki potansiyel kullanıcının migration ihtiyacını doğrulama hedefi. Talep yoksa veya resmi drop-in çözüm bulunursa tam MVP yatırımını durdurup kapsamı tekrar değerlendir.

### Hafta 03 — Horizon response semantics, HAL ve error mapping
**Hedef:** Tek tek route'ların farklı semantik üretmesini önlemek.

- [ ] HAL `_links`, `_embedded.records`, self/next/prev ve templated link builder.
- [ ] `limit`, `order`, `cursor` validation ve query encoding; opaque cursor codec.
- [ ] RPC error -> Horizon-compatible HTTP status/problem body sınıfları; upstream outage ve unsupported route ayrımı.
- [ ] Public base URL güvenli yapılandırması; istemci Host header'ına kör güvenme.
- [ ] JSON Schema ve profile support manifest; unsupported endpoint için belgelenmiş hata.
- [ ] Golden fixtures ile empty page, invalid cursor, unknown hash, rate limit ve sparse RPC page testleri.

**Teslimat:** `semantics/`, ortak route middleware, OpenAPI taslağı.

**Kabul:** Desteklenen tüm fixture'lar schema validation geçiyor; sparse page erken EOF sayılmıyor; unsupported endpoint başarı gibi dönmüyor.

**Bağımlılık:** Kişi 2 normalization/oracle kurallarını bağımsız tanımlar; Kişi 1 yalnız ortak sözleşmeyi paylaşır.

### Hafta 04 — Ledger ve transaction read API
**Hedef:** Güvenilir ledger/transaction kayıtları ve cursor traversal.

- [ ] Ledger detail/list ve transaction detail/list için RPC/data provider mapping.
- [ ] XDR ve metadata decode; status, hash, fee, time ve desteklenen Horizon alanlarını eşle.
- [ ] Ledger aralığı dışındaki isteklerde açık coverage hatası; geçmiş veri varmış gibi davranma.
- [ ] Asc/desc ordering ve page traversal; filtrelerin destek durumunu belgeleyip validate et.
- [ ] Time semantics ve protokol sürümü farklılıklarını fixtures ile doğrula.
- [ ] Bozuk XDR, failed transaction, boş ledger, pruned history ve pagination regression testleri.

**Teslimat:** Ledger/transaction routes, XDR parser, endpoint support matrix v1.

**Kabul:** SDK ile ledger/transaction read çağrıları geçiyor; aynı ledger snapshot'ta desteklenen alanlar Kişi 2'nin corpus'uyla uyuşuyor; history sınırları raporlanıyor.

### Hafta 05 — Account state ve trustline çözümü
**Hedef:** Yanlış veya eksik bakiye göstermeyen sınırlı account endpoint'i.

- [ ] `getLedgerEntries` ile bilinen account state ve ilgili entry türlerini oku.
- [ ] Trustline enumeration gereksinimi için `AccountDataProvider` sözleşmesi: completeness, as-of ledger, network ve coverage.
- [ ] Var olan indexer/provider seçeneklerini Kişi 3 ile değerlendir; bir doğrulanmış adapter veya küçük pilot materialized view seç.
- [ ] Native ve issued asset balance, liabilities, sequence ve desteklenen account metadata alanlarını kesin decimal/integer dönüşümleriyle eşle.
- [ ] Snapshot uyumu kontrolü; farklı ledger seviyelerinden gelen verileri sessizce birleştirme.
- [ ] Account not found, zero balance, multiple trustlines, stale provider, incomplete enumeration testleri.

**Teslimat:** Account route, provider interface, coverage/completeness documentation.

**Kabul:** Desteklenen account profilinde bakiye ve trustline kayıtları doğrulanmış; eksik provider ile yanlış tam hesap cevabı dönmüyor.

**Risk:** Güvenilir enumeration yoksa endpoint kapsamı daraltılır; yalnız bilinen key lookup tam Horizon account cevabı olarak sunulmaz.

### Hafta 06 — CAP-67 event ingest ve normalization
**Hedef:** Klasik ve Soroban asset hareketlerini kaynağı izlenebilir biçimde modellemek.

- [ ] CAP-67 event topic/data decoding ve transaction metadata ilişkisini gerçek fixture'lar üzerinden doğrula.
- [ ] Transfer, mint, burn, clawback, fee ve authorization olaylarını ayır; hepsini ödeme sayma.
- [ ] Classic operation türleri ve path payment semantiği için XDR/metadata ile record mapping.
- [ ] Soroban SAC ve desteklenen token event'leri için opt-in normalized movement model.
- [ ] Muxed recipient ve beneficiary bilgisini yalnız doğrulanmış event/protocol alanlarından çıkar.
- [ ] Precision, failed transaction, duplicate events, unknown token schema testleri.

**Teslimat:** `payments/normalize.ts`, event classifier, provenance fixtures, normalization spec.

**Kabul:** Desteklenen transfer türleri test corpus'unda doğru sınıflandırılıyor; bilinmeyen event karantinaya/uyarıya gidiyor; klasik Horizon payment semantics ile extended stream ayrı tutuluyor.

### Hafta 07 — Durable event store ve backfill
**Hedef:** Stream kopmalarında replay ve veri boşluğu kontrolü.

- [ ] PostgreSQL migration: source event identity, normalized record, ledger checkpoint, coverage aralığı.
- [ ] Idempotent insert ve checkpoint commit aynı transaction içinde; crash-safe ingestion.
- [ ] Batch fetch, sparse pagination, ordering ve cursor advancement.
- [ ] RPC retention dışı aralık için açık history adapter ve backfill; doğrulanmamış history için gap state.
- [ ] Network mismatch, duplicate ingest, crash-before-commit, crash-after-commit, interrupted backfill testleri.
- [ ] Stream store retention ve disk büyümesi ölçümü; secrets içermeyen operasyon metrikleri.

**Teslimat:** DB migrations, ingest worker, replay API (internal), coverage diagnostics.

**Kabul:** Aynı batch tekrar işlendiğinde canonical kayıt çoğalmıyor; checkpoint kayıp kayıt üretmiyor; bilinmeyen boşluklar readiness/coverage çıktısında görünür.

### Hafta 08 — Payments REST API ve MVP entegrasyon kapısı
**Hedef:** Klasik Horizon payment list ve hesap filtresiyle gerçek SDK kullanımı.

- [ ] `/payments` ve `/accounts/{id}/payments` için record schema, HAL, order/limit/cursor.
- [ ] Payment identity ile Horizon paging token ilişkisini test et; birebir dönüştürme mümkün değilse cursor migration sözleşmesini açıkça belirt.
- [ ] Path payment ve muxed destination için desteklenen alanları koru; desteklenmeyeni raporla.
- [ ] Indexing lag ve coverage metriklerini route davranışına bağla.
- [ ] Extended asset movement endpoint'ini klasik uyumluluk sözleşmesinden ayır.
- [ ] Kişi 2 ile accounts/payments/transactions differential test koşusu ve başarısızlık triage.

**Teslimat:** Payments routes, SDK demo v2, support matrix güncellemesi.

**Gate B:** Gerçek Horizon upstream'i olmayan Port üzerinde desteklenen account/payment/transaction akışlarının çalışması hedeflenir. Account kapsamı eksikse pilot açıkça sınırlı; kritik finansal uyuşmazlık varsa sonraki release engellenir.

### Hafta 09 — SSE streaming engine
**Hedef:** SDK'nın `.stream()` veya EventSource davranışını destekleyen gerçek SSE runtime.

- [ ] Content negotiation, SSE framing, heartbeat, cancellation ve connection cleanup.
- [ ] Replay-to-live geçişi: high-water mark, buffered events ve atomic checkpoint üzerinden yarış durumlarını engelle.
- [ ] Cursor ve `Last-Event-ID` önceliğini gerçek Horizon/SDK davranışıyla doğrula; bilinmeyen cursor hata semantiği.
- [ ] Account-filtered payment stream; per-client backpressure ve bounded queue.
- [ ] Proxy buffering, idle timeout, connection limits ve graceful shutdown davranışlarını Kişi 3 ile test et.
- [ ] Disconnect/reconnect, slow consumer, duplicate replay ve process restart testleri.

**Teslimat:** SSE engine, testnet stream demo, reconnection spec.

**Kabul:** Test corpus'unda zorunlu kopma ve yeniden bağlanma sonrasında kayıp yok; duplicate teslimat ihtimali idempotent tüketim sözleşmesiyle yönetiliyor. End-to-end exactly-once garantisi verilmez.

### Hafta 10 — Stream reliability ve tarihsel kapsam
**Hedef:** Kontrollü arıza altında ödeme verisi kaybı riskini ölçmek.

- [ ] 100+ fixture transferli replay/reconnect senaryosu; daha büyük sentetik yük testi.
- [ ] RPC outage, provider rotation, retention boundary, 429, sparse pages ve restart fault injection.
- [ ] Checkpoint drift, source lag, coverage gap ve replay queue metrikleri.
- [ ] Bounded retry, reconnect policy, replay catch-up limit; gap varsa açık fail/degraded state.
- [ ] Kişi 2'nin bağımsız SSE parity harness'ında kritik farkları kapat.
- [ ] Kişi 3'e alert threshold önerisi ve stream incident runbook ver.

**Teslimat:** Fault-injection test suite, reliability raporu, stream runbook.

**Kabul:** Test edilen coverage penceresinde sıfır kayıp; duplicate kayıtlar canonical store'da çoğalmıyor; retention dışı veride sessiz devam yok.

### Hafta 11 — Güvenli transaction submission (P2)
**Hedef:** İmzalı işlemi değiştirmeden gönderme; güvenli değilse read-only kalma.

- [ ] `POST /transactions` request formatını, envelope validation ve RPC send/get transaction mapping'ini doğrula.
- [ ] Private key, imza üretimi ve custody kapsam dışı; yalnız imzalı XDR kabul et.
- [ ] Network/size/content-type validation ve submission rate limits.
- [ ] Timeout/unknown/pending/failure/success durumlarını belgeleyip Horizon-compatible subset'e eşle.
- [ ] Aynı hash için status lookup; belirsiz sonuçta otomatik yeniden submission veya yeni transaction üretme.
- [ ] Testnet success/failure, timeout-after-send, duplicate envelope, invalid XDR, network mismatch testleri.
- [ ] Shadow traffic yazma çağrılarını ikinci kez göndermeyecek: Kişi 2 ile read-only comparison veya offline replay anlaşması.

**Teslimat:** Submission adapter, testnet integration tests, güvenlik ADR'si.

**Kabul:** Write çağrısı yanlışlıkla iki upstream'e gitmiyor; belirsiz durumda güvenli ve anlaşılır sonuç veriliyor. Parity kanıtı eksikse route feature flag ile kapalı.

### Hafta 12 — Shadow Mode entegrasyonu ve bağımsız parity kapısı
**Hedef:** Kişi 2'nin oracle'ıyla Port'un migration correctness'ini ölçmek.

- [ ] Request correlation, snapshot/as-of ledger, source coverage ve response normalization metadata hook'ları.
- [ ] Shadow read isteklerinde runtime ve kontrol upstream'i arasında isolation; birinin arızası diğerini bozmuyor.
- [ ] P0/P1 endpoint için field mismatch, pagination mismatch, missing transfer, incorrect amount/error kategorileri.
- [ ] Fixture ve pilot verilerinden regression testleri; sensitive request/response alanlarını loglarda redact et.
- [ ] Kişi 2'nin parity raporunda runtime kaynaklı P0/P1 hataları kapat.
- [ ] Kişi 3'e pilot release candidate ve compatibility manifest ver.

**Gate C:** Desteklenen ve karşılaştırılabilir corpus için en az %99,9 semantic equivalence hedefi; kritik finansal alanlarda ve stream gap testlerinde sıfır hata. Unknown/unsupported vakalar ayrı raporlanır, başarı oranına gizlice dahil edilmez. Bu bir hedef, ölçülmüş sonuç değildir.

### Hafta 13 — Performans, güvenlik ve kaynak sınırları
**Hedef:** Pilot ortamda ölçülebilir ve güvenli runtime.

- [ ] Load test: concurrent REST reads, SSE connections, catch-up replay ve provider throttling.
- [ ] Query/response size, page limit, timeouts, per-client connection ve concurrency limits.
- [ ] Upstream URL allowlist, SSRF koruması, dependency audit, secret redaction, CORS/auth politikası.
- [ ] DB indexing, query plan, retention cleanup ve memory/CPU/disk profiling.
- [ ] Readiness/liveness, degraded mode, structured error ve metric cardinality kontrolü.
- [ ] Performans baseline: p50/p95/p99 latency, throughput, stream lag ve resource cost; hedefleri pilot donanımıyla kalibre et.

**Teslimat:** Benchmark script/raporu, security checklist, tuning config.

**Kabul:** Sınırlı yükte memory/queue kontrolsüz büyümüyor; timeout ve 429 kontrollü; kritik güvenlik bulguları kapatılmış veya release bloke edilmiş. SLA iddiası ancak ölçüm sonrası.

### Hafta 14 — Pilot entegrasyon ve cutover rehearsal
**Hedef:** Gerçek entegrasyonun sınırlı profile ile çalıştığını göstermek.

- [ ] Kişi 3'ün belirlediği pilotların endpoint/filter/SDK ihtiyaçlarını manifest ile karşılaştır.
- [ ] Staging'de read-only shadow, snapshot karşılaştırması ve kontrollü endpoint switch.
- [ ] Unsupported calls ve runtime mismatch için fix veya kapsam daraltma; pilot özelinde gizli workaround ekleme.
- [ ] Rollback config, checkpoint recovery ve incident simulation; write cutover yalnız açık onay ve başarılı güvenlik kapısı sonrası.
- [ ] Kişi 2'nin codemod çıktısını RPC-native karşılıklarla entegrasyon testine al.

**Teslimat:** Pilot-specific compatibility report katkısı, runbook ve RC2.

**Kabul:** En az bir gerçek uygulamada staging demo hedefi; iki pilot görüşmesi/entegrasyonu ekip hedefidir, mevcut traction değildir. Finansal kayıt farkı varsa production cutover yapılmaz.

### Hafta 15 — Exit Plan teknik desteği ve release hardening
**Hedef:** Port'un geçici bir migration runtime olarak kaldırılabilmesini sağlamak.

- [ ] Endpoint/feature kullanım telemetry'sini Kişi 2 ve 3 için anonim/aggregate formatta yayınla.
- [ ] Native RPC migration sonrasında kalan legacy çağrıları ve destek durumunu gösteren manifest export.
- [ ] Cursor/checkpoint export ve migration handoff formatı; portable schema versioning.
- [ ] DB upgrade/rollback, backup restore, graceful shutdown ve SDK compatibility matrix tekrar koşusu.
- [ ] Semver, deprecation policy, reproducible build, deployment config reference.

**Teslimat:** RC3, handoff/checkpoint spec, runtime upgrade/rollback runbook.

**Kabul:** Pilotun Port bağımlılığını ölçmek mümkün; native geçiş için gereken veri/handoff belgelenmiş; kullanıcı izni olmadan cutover veya runtime removal yapılmıyor.

### Hafta 16 — Release, kanıt paketi ve grant teslimi
**Hedef:** Çalışan, sınırları belli ve tekrar üretilebilir açık kaynak MVP.

- [ ] Clean checkout build, testnet smoke, dependency/license scan ve release tag.
- [ ] Endpoint coverage matrix final; supported/partial/unsupported/experimental sınıfları.
- [ ] Kişi 2 bağımsız parity, golden corpus ve reconnect sonuçlarıyla final regression.
- [ ] Kişi 3 ile hosted demo, pilot raporu, operations dokümanı ve grant milestone kanıtlarını tamamla.
- [ ] Production-ready iddiası için ayrı güvenlik/operasyon kontrolü; eksikse beta olarak yayınla.
- [ ] RPC v2/Portfolio API ve rakip gelişmelerini tekrar kontrol et; roadmap V2 için go/no-go kararı al.

**Teslimat:** Versioned runtime, CI evidence, release notes, protocol compatibility spec, benchmark ve pilot kanıtları.

**Gate D:** P0/P1 kabul kriterleri karşılanıyorsa release; P2 feature flag ayrı. Kritik veri doğruluğu, güvenlik veya erişilebilir history problemleri varsa public production sürümü yerine beta/read-only release veya erteleme.

## 5. Haftalık bağımlılık ve milestone özeti

| Hafta | Kişi 1 çıktısı | Kişi 2'ye aktarım | Kişi 3'e aktarım |
|---|---|---|---|
| 1 | Endpoint matrix, ADR | Test kapsamı | Pilot ihtiyaçları |
| 2 | RPC adapter, PoC | SDK fixture | Demo, provider ayarları |
| 3 | HAL/error/cursor | Semantik sözleşme | API contract |
| 4 | Ledger/transaction | Golden fixture | API kullanım örneği |
| 5 | Account/provider | Balance parity | Veri sağlayıcı seçimi |
| 6 | Event normalization | Transfer fixture | Coverage açıklaması |
| 7 | Durable ingest | Replay test hooks | DB deployment |
| 8 | Payment API | SDK/parity test | MVP demo |
| 9 | SSE | Reconnect oracle | Proxy config |
| 10 | Reliability | Fault corpus | Alerts/runbook |
| 11 | Submission (opsiyonel) | Safe write test | Feature flag |
| 12 | Shadow integration | Parity sonuçları | RC1 |
| 13 | Hardening | Regression baseline | Capacity plan |
| 14 | Pilot fixes | Pilot parity | RC2/cutover rehearsal |
| 15 | Exit hooks | Usage/handoff contract | RC3/operations |
| 16 | Release | Final test evidence | Grant/demo evidence |

## 6. Definition of Done

Bir issue ancak aşağıdaki koşullar sağlandığında kapanır:

- [ ] Kod review edilmiş ve CI build/lint/typecheck başarılı.
- [ ] Başarı, hata ve edge case testleri mevcut; fixture kaynağı ve sürümü kayıtlı.
- [ ] Desteklenen davranış ve bilinen eksikler endpoint matrix'e işlenmiş.
- [ ] Network/ledger coverage ve upstream hata durumları sessizce gizlenmiyor.
- [ ] Finansal değerler ve cursor'lar hassasiyet kaybetmiyor.
- [ ] Secrets, imzalı envelope veya hassas müşteri verisi gereksiz yere loglanmıyor.
- [ ] Kişi 2 bağımsız test için gerekli interface ve fixture'lara erişebiliyor.
- [ ] Deployment etkisi varsa Kişi 3'e config, migration ve rollback notu verilmiş.

### MVP başarı ölçütleri (önerilen; henüz ölçülmedi)

| Ölçüt | Kabul hedefi |
|---|---|
| SDK drop-in | En az bir sabitlenmiş resmi JS Horizon SDK sürümünde desteklenen read akışları |
| Semantic parity | Karşılaştırılabilir test corpus'unda %99,9+; finansal kritik alanlarda sıfır mismatch |
| SSE reliability | Tanımlı coverage penceresinde test edilen disconnect/replay/restart senaryolarında sıfır eksik canonical event |
| Data integrity | Snapshot uyumu, precision ve incomplete history testleri geçer |
| Horizon independence | Normal runtime veri akışında Horizon upstream zorunluluğu yok; Horizon yalnız test oracle veya açıkça işaretli geçici migrasyon kaynağı olabilir |
| Security | Açık kritik bulgu yok; write endpoint ayrı kapıya tabi |
| Traction | En az iki ekipten doğrulanmış ihtiyaç ve en az bir staging pilotu hedefi (ekip ortak sorumluluğu) |

## 7. Risk register

| Risk | Etki | Kişi 1 aksiyonu |
|---|---|---|
| RPC v2 veya Portfolio API kapsamı hızla genişler | Backend farklılaşması azalır | Adapter tasarımı; haftalık roadmap kontrolü; parity/exit odağını koru |
| RPC history retention veya classic events eksik | Eksik payment feed | Capability discovery, coverage, fallback provider; sessiz veri kaybını engelle |
| Trustline enumeration yetersiz | Yanlış account response | Snapshot-aware provider; account profile daralt veya route kapat |
| SSE cursor semantiği birebir taşınamaz | Reconnect sırasında kayıp veya tekrar | Horizon fixture doğrulaması, açık cursor handoff, idempotent replay |
| Shadow mode yazma işlemini tekrarlar | Finansal işlem riski | Sadece read shadow; write için offline fixture ve status comparison |
| Ürün tam Horizon klonuna dönüşür | 16 haftalık plan aşılır | P0/P1/P2 önceliği; indexer-heavy endpoint'leri V2'ye bırak |
| Pilot bulunmaz | Grant ve pazar tezi zayıflar | PoC sonrası Gate A ve hafta 14'te go/no-go; teknik yatırım kapsamını küçült |
| Doğrudan rakip ortaya çıkar | Özgünlük zayıflar | Ürün tezini tekrar değerlendir; yalnız isim/AI farkıyla devam etme |

## 8. Referanslar ve doğrulama notu

- `forgereadme.md` — Port bölümü, özellikle satır 68–80.
- `Pasted text.txt` — Fizibilite raporu; rakip matrisi, MVP, test stratejisi ve go/no-go kriterleri.
- Stellar geliştirici dokümantasyonu: https://developers.stellar.org/
- Stellar RPC kaynak kodu: https://github.com/stellar/stellar-rpc
- Stellar protokol teklifleri (CAP-67 dahil): https://github.com/stellar/stellar-protocol
- Stellar JavaScript SDK: https://github.com/stellar/js-stellar-sdk
- SCF Handbook: https://github.com/stellar/scf-handbook

Bu bağlantılar uygulama sırasında güncel teknik sözleşmeleri doğrulamak içindir. Planın yazımında yeni bir canlı rakip taraması veya kaynak kod denetimi yapılmamıştır. Fizibilite raporundaki rakipsizlik iddiaları mutlak kanıt olarak kabul edilmez. Başlamadan önce ekip üyelerinin tecrübesi, haftalık çalışma kapasitesi, pilot sağlayıcılar ve SDK sürümleri kesinleştirilmelidir.
