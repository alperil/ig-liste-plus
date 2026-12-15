# IG Liste Plus

Instagram'ın **takipçi** ve **takip edilen** listelerini daha kullanışlı hale getiren bir Chrome eklentisi (Manifest V3).

Listedeki her kullanıcının altına **gönderi · takip · takipçi** sayılarını ekler ve listeyi bu sayılara ve anahtar kelimelere göre filtrelemeni sağlar.

## Özellikler

- **İstatistik satırı:** Her kullanıcı adının altında gönderi, takip edilen ve takipçi sayısı görünür.
- **Kelime filtresi:** Kullanıcı adında veya isminde geçen kelimeye sahip hesapları gizler (ör. `bot`, `free`).
- **Sayısal filtreler:** En az / en fazla gönderi, takipçi ve takip sayısı.
- **Takip / takipçi oranı:** En fazla takip/takipçi oranına göre filtreler. Bot ve sahte hesapları ayıklamak için işe yarar.
- Hesap bilgisi istemez. Yalnızca instagram.com'a istek atar, başka hiçbir yere veri göndermez. Sayılar ve filtre ayarların tarayıcıda saklanır.

## Kurulum (derlemeye gerek yok)

Eklenti düz JavaScript ile yazıldı, build adımı yok.

1. [Releases](../../releases/latest) sayfasından `ig-liste-plus.zip` dosyasını indir ve bir klasöre çıkar.
   (Ya da repoyu `Code → Download ZIP` ile indirebilirsin.)
2. Chrome'da `chrome://extensions` adresini aç.
3. Sağ üstten **Geliştirici modu**nu aç.
4. **Paketlenmemiş öğe yükle** düğmesine tıkla ve çıkardığın klasörü seç.
5. [instagram.com](https://www.instagram.com) sayfasını yenile (F5).

Chromium tabanlı diğer tarayıcılarda (Edge, Brave vb.) da aynı şekilde çalışması beklenir.

## Kullanım

1. Instagram'da bir profile git.
2. **Takipçiler** veya **Takip edilen** listesini aç.
3. Kullanıcıların altında istatistik satırı belirir. Üstteki filtre çubuğundan filtreleri kullanabilirsin.

Filtre açıkken eklenti, Instagram'ın kendi listesini gizleyip yerine kendi listesini gösterir. Bunun nedeni Instagram'ın satırları gizlendiğinde listeyi sonsuza kadar yüklemeye çalışıp sekmeyi dondurmasıdır.

## Nasıl çalışıyor?

- Sayılar, kullanıcının profil sayfasındaki `og:description` meta etiketinden okunur. Sayfanın yalnızca başlangıcı indirilir.
- Filtre açıkken liste, Instagram'ın `friendships` uç noktasından sayfa sayfa (50'şer kullanıcı) çekilir.
- Tarayıcı izni olarak yalnızca `storage` kullanılır. Eklenti sadece `https://www.instagram.com/*` adresinde çalışır.

## Bilinen sınırlar

- Instagram, başkalarının büyük hesaplarının takipçi listesini ciddi şekilde kısıtlar. Bu hesaplarda liste eksik gelebilir.
- Instagram arayüzünü ve uç noktalarını sık değiştirir. Bir güncelleme eklentiyi bozabilir. Bozulursa [issue](../../issues) aç.
- Çok sayıda kullanıcı için art arda istek atıldığından Instagram geçici olarak hız sınırı uygulayabilir.

## Yasal uyarı

Bu proje **resmi değildir**. Instagram veya Meta ile bağlantısı yoktur. Instagram'ın belgelenmemiş uç noktalarını kullanır ve Instagram'ın kullanım koşullarına aykırı sayılabilir. Kullanım sorumluluğu sana aittir.

## Geliştirme

```
manifest.json   # eklenti tanımı
content.js      # istatistikler, filtre çubuğu, liste çekme
content.css     # görünüm
```

Kodu değiştirdikten sonra `chrome://extensions` sayfasında eklentinin ↻ düğmesine, ardından Instagram sekmesinde F5'e bas.

---

# English

**IG Liste Plus** is an unofficial Chrome (MV3) extension that adds *posts · following · followers* counts under every user in Instagram's followers/following lists, with hide-by-keyword, numeric and following/followers-ratio filters.

**Install:** download `ig-liste-plus.zip` from [Releases](../../releases/latest), unzip it, open `chrome://extensions`, enable *Developer mode*, click *Load unpacked* and select the folder, then reload Instagram. No build step is needed.

Not affiliated with Instagram or Meta. It relies on undocumented endpoints and may break at any time. Use at your own risk.

## Lisans

[MIT](LICENSE)
