# Okey

Arkadaşlarla tarayıcıda oynanan 4 kişilik **101 okey**. Telefon (iOS / Android) ve bilgisayarda çalışır, kurulum gerektirmez; ana ekrana eklenince uygulama gibi açılır. Eksik koltuklara bot oturur, oyundan düşen oyuncunun yerine geri dönene kadar bot oynar.

## Yapı

| Klasör | Ne |
| --- | --- |
| `packages/engine` | Kural motoru (saf TypeScript). [sinanhalef/okey-101](https://github.com/sinanhalef/okey-101) projesinden MIT lisansıyla alındı, lisansı klasörde. |
| `packages/bot` | Bot: el analizi (en iyi per dizilimi, çiftler), açma / işleme / atma kararları. `sim.ts` botları birbirine karşı oynatır. |
| `packages/shared` | Tarayıcı ↔ sunucu mesaj tipleri, kural ve hata metinleri. |
| `server` | Node + WebSocket sunucusu. Oyun durumu sadece sunucuda; herkes yalnız kendi elini görür. Odalar `DATA_DIR/rooms.json`'a yazılır. |
| `web` | Vite + TypeScript arayüz (çerçevesiz). Dört tema, sürükle-bırak ıstaka, PWA. |
| `docs/kurallar.md` | Oyunun kural belgesi (10 ev kuralı dahil). |

## Komutlar

```bash
npm install
npm test                      # motor testleri
npm run typecheck
npm run sim -- 40 9           # 40 maç bot simülasyonu (isteğe bağlı 3. argüman: k1,k2,...)
npx tsx server/test/e2e.ts    # gerçek sunucu + WebSocket ile uçtan uca maç

npm run dev:server            # :8787
npm run dev:web               # :5173 (/ws sunucuya yönlendirilir)

./deploy/sunucu-kur.sh        # sunucuya kur / güncelle
```
