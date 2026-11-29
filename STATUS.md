# Mandate — Status

Proyek: HSK Chain Horizon, Track 1 (AI Agent Trading). Deadline submit: **3 Des 2026 11:00 WIB**.

## Wallet proyek
- Alamat publik: `0x17b49Cf6FC58e26efa531d1B3e9988E94c87D513`
- File: `.wallet.json` (chmod 600, di-.gitignore). Private key/mnemonic TIDAK pernah ditampilkan di mana pun.
- Faucet SUDAH diklaim (1 HSK testnet masuk; saldo setelah deploy + uji ±0,09 HSK).

## Kompilasi — SELESAI ✅
- solc 0.8.39 (solc-js), target EVM `paris`.
- Artefak di `artifacts/`: MockToken, PolicyRegistry, SimpleAMM, AgentExecutor (abi + bytecode).
- Uji logika lokal (Ganache in-process, `npm test`): **15/15 PASS**.

## Deploy — SELESAI ✅ (HSK testnet, chain ID 133, RPC https://testnet.hsk.xyz)
Alamat resmi ada di `deployments.json`:
- tHSK (tokenA): `0x9b4afabA42B2873Db01cA1C68547a278CFB2d4F2`
- tUSD (tokenB): `0x7C576bEF0a7590e1c522Ff2aDCe47C0161266446`
- SimpleAMM: `0xe97Ac9c83A62af8905048CC803E1C40C19d74aa5`
- PolicyRegistry: `0xbA7261e304B1bD45295d2a510E6fb4C04EC4993b`
- AgentExecutor: `0xDC66C5945bA1976Aa40c9F1687B3cE577Cc0a8a1`
- Likuiditas awal 1.000 tHSK / 100.000 tUSD (spot awal 100 tUSD/tHSK); modal agen 20.000 tUSD di executor.
- Policy default on-chain: maxTrade 20%, maxPosition 50%, dailyLoss 5%, stopLoss 10%, enabled.
- CATATAN TEKNIS: `PolicyRegistry.getPolicy()` hanya bisa dipanggil kontrak executor (onlyExecutor). Kode off-chain membaca policy lewat getter publik `policy()`.

## Agen + UI — SELESAI ✅ (teruji end-to-end di testnet, 30 Nov 2026 ±01:00–01:06 WIB)

### Cara menjalankan (dari ~/workspace/hsk-hackathon)
```bash
# 1. Market bot (pembuat pergerakan harga) — interval default 8 dtk
node agent/market-bot.js            # env: MARKET_INTERVAL_MS, MARKET_BUY_MIN/MAX, MARKET_SELL_MIN/MAX, MARKET_PHASE_MIN/MAX

# 2. Agen trading otonom — siklus default 10 dtk
node agent/agent.js                 # env: AGENT_INTERVAL_MS, EMA_FAST, EMA_SLOW, BUY_FRACTION_OF_LIMIT

# 3. Dashboard + chat mandat — http://localhost:8080
node ui/server.js                   # env: PORT (default 8080)
```
Ketiganya berhenti bersih dengan Ctrl+C (SIGINT). Log: `agent/market.log`, keputusan agen di `agent/decisions.log` (JSONL), snapshot UI di `agent/state.json`.

### Komponen
- `agent/market-bot.js` — noise trader dari wallet deployer: swap acak kecil dua arah langsung di SimpleAMM, random walk dengan fase tren (6–12 swap per fase, 75% mengikuti tren), anggaran kumulatif dibatasi (default 60.000 tUSD beli / 600 tHSK jual).
- `agent/agent.js` — loop: baca spot + riwayat harga (maks 200 titik), baca policy on-chain tiap siklus, panggil `checkStopLoss()` bila ada posisi, sinyal crossover EMA(5)/EMA(13). Beli = 50% dari batas maxTrade policy × saldo tUSD executor. Jual = keluar seluruh posisi dalam potongan sebesar batas maxTrade (gerbang on-chain membatasi satu sell ≤ maxTradeBps dari saldo tokenA). Hasil tiap order dibaca dari event receipt: `TradeExecuted` → EXECUTED, `PolicyViolation` → REJECTED: <alasan>.
- `ui/server.js` — HTTP port **8080**: `GET /` dashboard; `GET /api/state` (harga + riwayat, posisi/PnL/saldo executor dari chain, policy aktif dari `policy()`, 20 event executor terakhir, feed keputusan agen); `POST /api/policy` (setPolicy oleh wallet owner, balas tx hash); `POST /api/force-violation` (executeBuy 3× batas maxTrade → mengembalikan alasan PolicyViolation).
- `ui/index.html` — satu halaman tema gelap (Bahasa Inggris): grafik harga canvas (refresh 5 dtk), panel posisi + PnL real-time, panel policy on-chain, kotak chat mandat dengan parser rule-based (preset konservatif 10/30/3/5, seimbang 20/50/5/10, agresif 40/80/10/15; persen eksplisit dalam teks menimpa preset; "berhenti/nonaktif" → tradingEnabled=false), chip hasil parse bisa diedit manual lalu dipublikasikan ke chain, feed keputusan + event, tombol demo pelanggaran policy.

### Hasil uji live (testnet, proses uji sudah dihentikan semua)
- Market bot: harga bergerak 100 → terendah ±86,7 → pulih ke ±95–96 tUSD/tHSK; puluhan swap tercatat di `agent/market.log` (contoh tx `0x19a294d68d750ebfc143493ce8d21e048ad9f3dfdb2b9545522334f055df4c07`).
- Agen: **EXECUTED BUY** pada crossover bullish — menghabiskan 2.000,00 tUSD (= 50% × batas 20% × saldo 20.000), menerima 22,1181 tHSK @ 90,4236. Tx: `0x73de3c31ea90dcae69b022ebc89ee3146336a287ee0d7bbc4cc2b74e597972a2`. Keputusan tercatat di `agent/decisions.log`.
- `POST /api/force-violation`: percobaan beli 10.800 tUSD vs batas 3.600 tUSD → **PolicyViolation: MAX_TRADE_SIZE**, dana tidak bergerak. Tx: `0xbec5ba4eb1962e6dcb766f86aff11e6865b4125d48b6bb0b1144def0e9eb56b6`.
- `POST /api/policy`: setPolicy 25% terkonfirmasi (tx `0x02cb44444e71e2f3d3c6749e9295ff3371812778d9480fe040e2ebe11ed7d232`), lalu dikembalikan ke default 20% (tx `0x1706415e3f95d14e59d7fba5975f4ada2c807e7b76875d21275d4bfee40697ff`).
- Snapshot akhir uji: spot ±95,40; posisi terbuka 22,1181 tHSK @ entry 90,4236; PnL tak terealisasi **+109,97 tUSD**; total nilai akun 20.109,97 tUSD. Posisi ini DIBIARKAN TERBUKA di executor (milik demo berikutnya).
- UI: `GET /` HTTP 200; `/api/state` menjawab data chain nyata (spot, policy, event TradeExecuted + PolicyViolation terbaca dari chain).

## Repo publik — SELESAI ✅
- GitHub: https://github.com/putriwindiasty22/mandate-agent (publik, branch `main`, 23 file ter-commit).
- README.md lengkap di root (konsep, arsitektur, alamat kontrak testnet + tautan explorer, cara menjalankan, panduan demo, catatan keamanan).
- Keamanan terverifikasi: `.wallet.json` TIDAK ter-commit (dicek via `git ls-files` lokal + tree API GitHub); `node_modules/`, `*.log`, dan `agent/state.json` ter-.gitignore. Artefak kompilasi (`artifacts/`) dan `deployments.json` sengaja dimasukkan untuk juri.

## Langkah berikutnya
1. Jalankan tiga komponen untuk sesi demo/video: market bot → agen → UI.
2. Rekam video demo (mandat → publish policy → agen trade → coba langgar → stop-loss skenario).
3. Submit DoraHacks sebelum 3 Des 2026 11:00 WIB.
