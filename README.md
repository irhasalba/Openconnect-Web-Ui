# GP Connect - Dual-Mode GlobalProtect & WireGuard VPN Client

Web UI untuk **GlobalProtect VPN** (`gpclient` dari [yuezk/GlobalProtect-openconnect](https://github.com/yuezk/GlobalProtect-openconnect)) dan **WireGuard VPN** (`wg-quick` / `wg`), dalam satu aplikasi dengan mode switcher.

## 🚀 Versi Baru: Bun Edition

Aplikasi ini telah di-rewrite menggunakan **Bun** (runtime JavaScript yang super cepat) dengan:
- ⚡ **Hono** - Web framework modern dan ringan
- 🗄️ **Bun.sqlite** - Database SQLite built-in
- 🔧 **TypeScript** - Type-safe development
- 📦 **Zero Python dependencies** - Pure JavaScript/TypeScript

### Performa
- Startup time: ~50ms (vs Python ~500ms)
- Memory footprint: ~30MB (vs Python ~100MB)
- Request latency: <1ms

## Fitur

✅ **Dual Mode (GlobalProtect & WireGuard)**: Ganti mode langsung dari halaman Connect (satu koneksi aktif pada satu waktu dengan auto-disconnect saat berpindah)  
✅ **WireGuard `.conf` Import**: Upload file `.conf` atau paste isinya; config disimpan di SQLite (`portals.db`) tanpa menyimpan file `.conf` permanen di disk (file sementara `0600` di runtime dir hanya dibuat selama `wg-quick up/down` lalu langsung dihapus)  
✅ **Live WireGuard Stats**: Menampilkan Address, Endpoint, Handshake terakhir, dan traffic Rx/Tx dari `wg show`  
✅ **Simple GlobalProtect**: Hanya input URL portal (contoh: `xxx-xxx-xxx.com`)  
✅ **SAML/SSO Support**: Otomatis membuka browser untuk login SSO  
✅ **Auto Gateway & Session Caching**: Memilih gateway otomatis dan menyimpan session login  
✅ **Real-time Logs**: Monitoring log koneksi GlobalProtect & WireGuard langsung dari browser  

## Requirements

Aplikasi ini memerlukan:
- **Bun** (runtime JavaScript - auto-install via setup script)
- **GlobalProtect mode**: `gpclient` (`/usr/bin/gpclient`) dan `openconnect` (`/usr/sbin/openconnect`)
- **WireGuard mode**: `wireguard-tools` (`wg` & `wg-quick`)
- **Passwordless sudo** untuk tool yang digunakan (bisa jalan salah satu mode saja jika tool mode lain belum terinstall)

## Setup (Satu kali saja)

### 1. Install Dependencies

```bash
cd ~/gp_connect
./setup.sh
```

Script ini akan:
- Install Bun (jika belum ada)
- Install `openconnect` dan `wireguard-tools`
- Install npm dependencies
- Configure passwordless sudo untuk GlobalProtect & WireGuard

Atau manual:
```bash
# Install Bun
curl -fsSL https://bun.sh/install | bash

# Install dependencies
bun install

# Install openconnect & wireguard-tools
sudo apt install openconnect wireguard-tools
```

### 2. Configure Passwordless Sudo

**PENTING**: Agar aplikasi bisa memulai VPN GlobalProtect dan WireGuard tanpa prompt password, jalankan:

```bash
echo '%sudo ALL=(ALL) NOPASSWD: /usr/sbin/openconnect, /usr/bin/gpclient, /usr/bin/gpauth, /usr/bin/wg-quick, /usr/bin/wg' | sudo tee /etc/sudoers.d/globalprotect-openconnect
sudo chmod 0440 /etc/sudoers.d/globalprotect-openconnect
```

Verifikasi:
```bash
sudo -n gpclient --version
sudo -n wg --version
```

Jika tidak ada error, setup berhasil!

## Cara Menggunakan

### 1. Jalankan Server

```bash
cd ~/gp_connect
./run.sh
```

Atau manual:
```bash
bun run server.ts
```

### 2. Buka Browser

Akses: **http://localhost:5000**

### 3. Connect ke VPN

Pilih mode **GlobalProtect** atau **WireGuard** menggunakan switcher di bagian atas kartu koneksi:

#### Mode GlobalProtect
1. Pilih portal tersimpan atau klik **"Connect VPN"** lalu masukkan portal address: `xxxx-xx-xx.com`
2. Klik **"Connect"**

**Untuk portal SAML/SSO**:
- Browser akan otomatis terbuka
- Login dengan kredensial SSO kamu
- Setelah berhasil, tutup browser dan kembali ke aplikasi

**Untuk portal Username/Password**:
- Masukkan username dan password saat diminta

#### Mode WireGuard
1. Klik ikon kelola profil di sebelah dropdown untuk membuka **Manage WireGuard Profiles**
2. Upload file `.conf` (atau paste isi `.conf`), beri nama profil, lalu klik **Import Profile**
3. Pilih profil di dropdown lalu klik **"Connect WireGuard"**
4. Saat berpindah ke mode/profil lain ketika VPN masih aktif, aplikasi otomatis memutus VPN lama sebelum menyambung yang baru

### 4. Disconnect

Klik tombol **"Disconnect"** di halaman utama.

## Development

### Run in dev mode (auto-reload)
```bash
bun --watch server.ts
```

### Run tests
```bash
bun test
```

## Troubleshooting

### Error: "sudo requires password"

Setup passwordless sudo belum dikonfigurasi. Jalankan:
```bash
./setup.sh
```

### Error: "`wg-quick: ... /run/user/.../gp-connect/wg-*.conf: Permission denied`"

Di Ubuntu 25.04+ / 26.04+, profil AppArmor bawaan (`/etc/apparmor.d/wg-quick`) membatasi `wg-quick` hanya boleh membaca file di `/etc/wireguard/`. Jalankan `./setup.sh` atau tambahkan override lokal AppArmor secara manual:
```bash
sudo tee -a /etc/apparmor.d/local/wg-quick > /dev/null <<'EOF'
file r @{run}/user/@{uid}/gp-connect/*.conf,
file r /tmp/gp-connect-@{uid}/*.conf,
EOF
sudo apparmor_parser -r /etc/apparmor.d/wg-quick
```

### Error: "gpclient not found"

Install GlobalProtect-openconnect:
```bash
# Untuk Debian/Ubuntu:
sudo apt install globalprotect-openconnect

# Atau download dari:
# https://github.com/yuezk/GlobalProtect-openconnect/releases
```

### Error: "Bun not found"

Install Bun:
```bash
curl -fsSL https://bun.sh/install | bash
source ~/.bashrc
```

### Browser tidak terbuka untuk SAML login

1. Pastikan kamu menjalankan aplikasi di desktop (bukan server remote)
2. Browser default sistem harus sudah dikonfigurasi
3. Coba jalankan manual dari terminal:
   ```bash
   sudo gpclient connect xxxx-xx-xx.com --browser
   ```

### VPN connect tapi tidak bisa browsing

Periksa routing dan DNS:
```bash
ip route
cat /etc/resolv.conf
```

## Portal yang Sudah Ditest

✅ **xxxx-xx-xx.com** (SAML/SSO)  
✅ Portal dengan username/password  

## Struktur Folder

```
gp_connect/
├── server.ts           # Backend Bun/Hono (GlobalProtect + WireGuard API)
├── wireguard.ts        # Parser .conf, transient temp-file runner, wg show stats
├── server.test.ts      # API & dual-mode state test suite
├── wireguard.test.ts   # Unit tests untuk modul WireGuard
├── frontend.test.ts    # Smoke tests untuk aset frontend
├── package.json        # Dependencies
├── bun.lock            # Lock file
├── templates/
│   └── index.html      # UI utama (dual-mode)
├── static/
│   ├── css/style.css   # Styling
│   └── js/app.js       # Frontend logic
├── run.sh              # Launch script
├── setup.sh            # Setup script (openconnect + wireguard-tools + sudoers)
└── README.md           # File ini
```

## Technical Details

- **Runtime**: Bun 1.4+
- **Framework**: Hono (Express-like, but faster)
- **Database**: Bun.sqlite (built-in, menyimpan daftar portal & profil WireGuard)
- **PTY**: Bun.Terminal for interactive gpclient
- **Frontend**: Vanilla JavaScript + modern CSS
- **VPN Protocols**: GlobalProtect (Palo Alto Networks) & WireGuard (`wg-quick` / `wg`)

## Why Bun?

| Metric | Bun | Python (Flask) |
|--------|-----|----------------|
| Startup Time | ~50ms | ~500ms |
| Memory Usage | ~30MB | ~100MB |
| Request Latency | <1ms | ~5ms |
| Dependencies | 2 npm packages | 3 pip packages |

## Credits

- [yuezk/GlobalProtect-openconnect](https://github.com/yuezk/GlobalProtect-openconnect) - gpclient backend
- [OpenConnect](https://www.infradead.org/openconnect/) - VPN client library
- [Bun](https://bun.sh) - Fast all-in-one JavaScript runtime
- [Hono](https://hono.dev) - Fast, lightweight web framework

## License

MIT License - Feel free to use and modify!

---

**Note**: Aplikasi ini adalah web wrapper untuk `gpclient`. Semua kredensial dan session disimpan oleh `gpclient` di cache lokal, tidak dikirim ke server manapun.
