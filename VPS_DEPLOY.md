# Panduan Deploy MangaFlow di VPS Indonesia (Aktifkan Komiku Sub Indo 24/7)

Di server cloud internasional seperti Vercel (AWS), `komiku.org` memblokir IP datacenter (`HTTP 403`). Dengan menjalankan backend MangaFlow di **VPS ber-IP Indonesia** (misal: Biznet Gio, IDCloudHost, Niagahoster, Rumahweb, Dewaweb, atau VPS lokal lainnya), seluruh 4 mesin **Quad-Source Smart Hybrid** (`MangaDex` + `MangaKatana` + `MangaPill` + `Komiku Sub Indo`) berjalan **100% penuh 24/7**.

---

## Opsi 1: Deploy Cepat via PM2 (Ubuntu / Debian)

### 1. Login SSH ke VPS Indonesia & Install Node.js 20 + PM2
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git
sudo npm install -g pm2
```

### 2. Clone Repo & Install Dependencies
```bash
git clone https://github.com/zrilxd20-code/mangaflow.git
cd mangaflow
npm ci --omit=dev
```

### 3. Jalankan Server 24/7 dengan PM2
```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

### 4. Cek Healthcheck
```bash
curl http://127.0.0.1:3000/api/health
```
Pastikan status `"ok"` dan `providers` menampilkan `["mangadex","mangakatana","mangapill","komiku"]`.

---

## Opsi 2: Deploy via Docker (1 Perintah)
```bash
git clone https://github.com/zrilxd20-code/mangaflow.git
cd mangaflow
docker build -t mangaflow .
docker run -d --name mangaflow --restart unless-stopped -p 3000:3000 mangaflow
```

---

## Pasang Domain + HTTPS Otomatis (Caddy — Paling Praktis)
```bash
sudo apt install -y caddy
```
Edit `/etc/caddy/Caddyfile`:
```caddyfile
domainkamu.com {
    reverse_proxy 127.0.0.1:3000
}
```
Lalu jalankan:
```bash
sudo systemctl reload caddy
```
Sertifikat SSL/HTTPS otomatis aktif dalam hitungan detik!
