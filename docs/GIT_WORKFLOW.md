# Git workflow <!-- diadaptasi dari SemanggiHub templates/child-repo/docs/GIT_WORKFLOW.md untuk fork T3 Code; semua cabang memakai namespace `semanggi/` -->

Cabang, Merge Request (MR/PR), dan promosi antar environment untuk fork Semanggi dari T3 Code (`semanggilab/SemanggiWork`). Dasar: riset Lean Engineering §5.5 dan §6.
Semua cabang milik Semanggi diawali `semanggi/` agar tidak menabrak cabang warisan upstream T3 Code (`main`, `master`, tag `v*`, dan pola cabang upstream lainnya).
Agen membaca berkas ini sebagai kebenaran untuk repo ini; bila ada `TBD` pada hal yang dibutuhkan sebuah langkah, agen berhenti dan bertanya (jangan menebak).

## 0. Profil repo (fakta per 3 Desember 2026; hanya fakta yang bisa diperiksa)

```
repo: semanggi-hub-t3 (fork T3 Code) · remote: git@gitlab.com:semanggi-lab/SemanggiWork.git (origin, satu-satunya) · platform: gitlab
cabang_environment:            # tiga cabang ini hanya berubah lewat MR/PR; SELALU berprefiks semanggi/
  develop: semanggi/develop   -> environment development
  staging: semanggi/staging   -> environment staging (padanan UAT)
  produksi: semanggi/master -> environment production
  status: ketiganya ada di origin sejak 3 Desember 2026 (develop dan staging disamakan dengan master saat bootstrap); status proteksi per cabang diperiksa pemilik di pengaturan GitLab. Cabang warisan develop/staging/master juga masih ada di remote.
ci: workflow warisan upstream tidak diubah (opsi A, CICD.md K-6); gerbang promosi milik fork: .github/workflows/promotion-gate.yml + scripts/promotion-gate.sh — aktif hanya bila mirror GitHub dipasang kembali; tanpa itu penegakan bergantung pada aturan dokumen ini
deploy_otomatis: tidak
approval: pemilik repo; agen tidak pernah approve atau merge
versi_dan_tag: kebijakan TBD (pemilik) · status 3 Des 2026: versi dasar apps/desktop/package.json (diselaraskan ke apps/server, apps/web, packages/contracts saat rilis); tag warisan upstream v0.1.x; namespace rilis Semanggi semanggi-v* (CICD.md §9.6) belum dipakai
hotfix: sama-dengan-fitur
verify: vp run check:changed (menggantikan verify.sh Hub; repo ini tidak memakai scripts/verify.sh dan .githooks Hub)
commit_checks: tidak ada (tanpa hook Hub di repo ini)
push_checks: [vp run check:changed]
```

## 1. Penamaan cabang kerja

| Jenis perubahan    | Prefiks             | Contoh                              |
| ------------------ | ------------------- | ----------------------------------- |
| Fitur              | `semanggi/feature/` | `semanggi/feature/pf-07-registry`   |
| Perbaikan bug      | `semanggi/fix/`     | `semanggi/fix/embed-error-handler`  |
| Perbaikan mendesak | `semanggi/hotfix/`  | `semanggi/hotfix/upload-validation` |

- Setelah prefiks: slug kebab-case singkat. **Slug yang sama dipakai di semua tahap** (`semanggi/feature/x` → `semanggi/feature-dev/x` → `semanggi/feature-stg/x`) agar mudah dilacak. Satu change OpenSpec = satu slug (`change-id`).
- **Cabang utama** (`semanggi/feature/`, `semanggi/fix/`, `semanggi/hotfix/`) selalu dibuat dari `origin/semanggi/master` terbaru. Inilah sumber perubahan kanonis dan satu-satunya cabang kerja yang di-MR/PR ke produksi.
- **Tidak ada local `master` (atau `main`) di checkout ini.** Baseline selalu remote-tracking (`origin/semanggi/*`): jangan `git switch master` warisan, dan jangan memakai local `master`/`main` sebagai sumber (penghapusannya atas persetujuan pemilik). Checkout lokal `semanggi/develop|staging|master` untuk inspeksi boleh, asal tracking `origin/semanggi/*` dan tidak pernah dijadikan baseline cabang kerja.

  ```sh
  git fetch origin --prune
  git switch -c semanggi/feature/<slug> origin/semanggi/master
  ```

- **Cabang promosi** tidak dibuat dari cabang utama; masing-masing dibuat dari cabang environment tujuan lalu menerima commit terpilih lewat `git cherry-pick`:
  - `semanggi/feature-dev/`, `semanggi/fix-dev/`, `semanggi/hotfix-dev/` dari `origin/semanggi/develop`
  - `semanggi/feature-stg/`, `semanggi/fix-stg/`, `semanggi/hotfix-stg/` dari `origin/semanggi/staging`
- Jangan merge cabang utama ke cabang promosi, dan jangan merge cabang promosi ke cabang lain mana pun. Cherry-pick menjaga baseline tiap environment; SHA commit di tiap environment berbeda dan itu disengaja.

## 2. Alur promosi (berurutan, tiap tahap harus lulus dulu)

```text
semanggi/feature|fix|hotfix/<slug>   (dari origin/semanggi/master, diuji lokal)
        |
        +--> cherry-pick ke semanggi/...-dev/<slug>  (dari origin/semanggi/develop)  --> MR/PR semanggi/develop
        |        merge + pipeline lulus + verifikasi Development tercatat  = DEV VERIFIED
        |
        +--> cherry-pick ke semanggi/...-stg/<slug>  (dari origin/semanggi/staging)  --> MR/PR semanggi/staging
        |        merge + pipeline lulus + verifikasi Staging tercatat      = STG VERIFIED
        |
        +--> naikkan versi (bila aturan §0) --> MR/PR cabang utama ke semanggi/master --> merge --> tag
```

| Tahap       | Cabang promosi                                   | MR/PR ke           | Boleh dimulai bila                        |
| ----------- | ------------------------------------------------ | ------------------ | ----------------------------------------- |
| Development | `semanggi/…-dev/` dari `origin/semanggi/develop` | `semanggi/develop` | snapshot cabang utama lulus `push_checks` |
| Staging     | `semanggi/…-stg/` dari `origin/semanggi/staging` | `semanggi/staging` | **DEV VERIFIED**                          |
| Produksi    | cabang utama asli                                | `semanggi/master`  | **STG VERIFIED** dan versi dinaikkan      |

- **Tidak ada loncat tahap** dan tidak ada tahap paralel: MR/PR staging tidak dibuka sebelum develop lulus, MR/PR produksi tidak dibuka sebelum staging lulus.
- "Lulus" = MR/PR sudah di-merge **dan** pipeline cabang environment itu hijau **dan** uji tahap itu tercatat (bagian 6). Tanpa bukti tercatat, jangan menyatakan tahap _verified_.
- Cherry-pick: tentukan commit milik perubahan (`git log --reverse --no-merges origin/semanggi/master..semanggi/feature/<slug>`), cherry-pick SHA secara eksplisit, urut dari tertua, **selalu dengan `-x`** (`git cherry-pick -x <sha> ...`): baris `(cherry picked from commit <sha>)` adalah bukti asal yang diperiksa gerbang promosi. Jangan ikutkan merge commit atau commit tak terkait. Konflik diselesaikan terhadap baseline environment tujuan; setelah itu jalankan ulang uji yang terdampak.
- Temuan saat uji Development atau Staging diperbaiki **di cabang utama dulu**, lalu hanya commit perbaikan itu yang di-cherry-pick ke cabang promosi yang masih aktif. Bila perbaikan terjadi saat staging berjalan, tahap develop yang sudah lulus tidak diulang kecuali perbaikan menyentuh area yang diuji di sana.
- Jangan push langsung ke `semanggi/develop`, `semanggi/staging`, atau `semanggi/master`. Saat membuka MR/PR ke cabang environment, aktifkan hapus-cabang-sumber-setelah-merge.
- Fitur yang menyentuh lebih dari satu repo memakai slug yang sama di tiap repo (koordinasi di `release.md` Hub).
- Cabang `semanggi/feature/`, `semanggi/fix/`, `semanggi/hotfix/` tidak dihapus sebelum MR/PR produksi ter-merge.

## 3. Preflight sebelum push dan sebelum MR/PR

Jalankan: sebelum membuat cabang promosi, sebelum `git push`, dan segera sebelum membuka MR/PR. `push_checks` (`vp run check:changed`) sudah harus lulus pada snapshot yang sama.

1. `git fetch origin --prune`.
2. Bila source sudah ada di remote: `git rev-list --left-right --count <source>...origin/<source>` (hasil: `<hanya-lokal> <hanya-remote>`). Kanan `> 0` = lokal tertinggal; keduanya `> 0` = divergen. Jangan promosikan checkout usang dan jangan pull/merge/rebase otomatis: buat cabang bersih dari baseline yang benar lalu cherry-pick commit relevan. Source yang belum di-push boleh dipakai dengan SHA snapshot yang dicatat.
3. Cabang promosi selalu dari `origin/semanggi/<target>` terbaru. Setelah cherry-pick dan uji, fetch ulang lalu periksa tanpa mengubah worktree:

   ```sh
   git fetch origin --prune
   git merge-tree --write-tree origin/semanggi/<target> HEAD >/dev/null   # exit 0 = bisa di-merge; selain itu = konflik (butuh git >= 2.38)
   git rev-list --count HEAD..origin/semanggi/<target>                    # > 0 = target sudah bergerak
   ```

4. **Keselarasan dengan produksi (target `semanggi/develop` atau `semanggi/staging`).** Karena produksi dapat menerima peleburan langsung dari pemilik (jalur langsung CICD 6.3 belum tersedia di repo ini), `semanggi/develop` dan `semanggi/staging` harus memuat semua isi `semanggi/master` sebelum cabang promosi dibuat dan sebelum push:

   ```sh
   git fetch origin --prune
   git rev-list --count origin/semanggi/<target>..origin/semanggi/master    # > 0 = <target> tertinggal dari master
   git merge-base --is-ancestor origin/semanggi/develop origin/semanggi/master && echo "semanggi/develop ancestor semanggi/master"   # fast-forward mungkin
   ```

   Hitung `> 0` berarti **berhenti**: selaraskan dulu `<target>` dengan `semanggi/master` (fast-forward `semanggi/develop`, lalu `semanggi/staging`, ke `semanggi/master` bila keduanya ancestor; bila tidak, tandai ke pemilik) sebelum push atau membuka MR/PR. Penyelarasan menyentuh cabang terproteksi, jadi **agen tidak melakukannya sendiri**: laporkan dan minta pemilik. Tanpa langkah ini `promotion-gate` menolak MR/PR karena commit di `semanggi/master` tidak ada di tahap sebelumnya.

5. Catat hasil preflight (SHA source, SHA target, mergeable ya/tidak, waktu) di deskripsi MR/PR atau `batch.md`. Status mergeability di platform tetap diperiksa sebelum merge.

### Bila tertinggal, divergen, atau konflik

Selesaikan dengan **cherry-pick ke cabang bersih dari baseline terbaru**, bukan dengan merge atau rebase baseline ke cabang perubahan:

1. Identifikasi commit milik perubahan saja (`git log --reverse --no-merges origin/semanggi/<base>..<cabang-sumber>`).
2. `git switch -c <nama-cabang>-r2 origin/semanggi/<base>`; cherry-pick SHA eksplisit.
3. Konflik: pertahankan isi baseline, tambahkan hanya perubahan fitur, `git add`, `git cherry-pick --continue`. Bila arah penyelesaian tidak jelas, `git cherry-pick --abort` dan tanya pengguna.
4. Jalankan ulang uji yang terdampak dan perbarui bukti (bagian 6).
5. Cabang lama tidak dihapus atau di-force-push tanpa permintaan eksplisit. Bila sudah di-push atau punya MR/PR terbuka, tampilkan opsinya (`--force-with-lease` ke cabang yang sama, atau cabang `-r2` dan MR/PR diganti) dan tunggu persetujuan.

## 4. CI dan penegakan di platform

Ringkasan lintas repo dan status terkini ada di SemanggiHub `docs/semanggi-hub/CICD.md`.

- **Workflow warisan upstream tidak diubah** (opsi A, CICD.md K-6). Pemicu push `main` warisan tetap mati di fork; CI penuh kode tetap berjalan sebagai workflow upstream pada setiap PR.
- **Gerbang promosi milik fork**: `.github/workflows/promotion-gate.yml` menjalankan `scripts/promotion-gate.sh` pada setiap PR yang menarget cabang environment (aktif hanya bila mirror GitHub dipasang kembali; remote GitHub telah dihapus dari repo ini):

  | Target             | Nama cabang sumber yang sah                  | Syarat commit                               |
  | ------------------ | -------------------------------------------- | ------------------------------------------- |
  | `semanggi/develop` | `semanggi/(feature\|fix\|hotfix)-dev/<slug>` | tidak ada                                   |
  | `semanggi/staging` | `semanggi/(feature\|fix\|hotfix)-stg/<slug>` | tiap commit sudah ada di `semanggi/develop` |
  | `semanggi/master`  | `semanggi/(feature\|fix\|hotfix)/<slug>`     | tiap commit sudah ada di `semanggi/staging` |
  | lainnya            | —                                            | tidak ada gerbang                           |

  "Sudah ada di tahap sebelumnya" dibuktikan lewat trailer `(cherry picked from commit <sha>)` dari `git cherry-pick -x`, atau patch yang setara (`git cherry`). Merge commit diabaikan.

- **Penegakan platform**: di GitHub, fork publik membutuhkan berbayar/ruleset untuk proteksi cabang; sampai aktif, gerbang berjalan sebagai check dan kepatuhan bergantung pada dokumen ini. Di GitLab (origin), rencananya tiga cabang `semanggi/develop`, `semanggi/staging`, `semanggi/master` terproteksi (CICD.md bagian 4) tetapi belum ada pipeline wajib; bila MR GitLab dipakai, metode merge: merge commit atau fast-forward, **bukan squash** (squash menghapus trailer `-x` dan merusak bukti gerbang).
- **CD (deploy):** tidak ada; Work (T3) adalah komponen installer bundel (CICD.md §8.11), bukan target deploy.
- Bila workflow atau skrip gerbang diubah, ubahnya lewat alur promosi seperti perubahan lain.

### 4a. Jalur langsung

Jalur langsung `direct-to-master` (CICD 6.3) belum tersedia untuk repo ini. Perubahan alat/CI/config/skrip/docs yang tidak punya "uji Development/Staging" yang bermakna tetap lewat alur normal, atau atas keputusan eksplisit pemilik.

## 5. Operasi MR/PR

- Repo ini hanya memakai remote `origin` (GitLab) untuk baseline, push, dan MR; jangan menambah atau mereferensikan remote GitHub. PR gerbang promosi hanya relevan bila mirror GitHub diaktifkan kembali.
- Pakai `gh` (GitHub) atau `glab` (GitLab) bila terpasang dan sudah login; login adalah langkah pengguna. Jangan membaca atau mencetak token.
- Cek MR/PR yang sudah ada untuk cabang itu sebelum membuat yang baru.
- Tampilkan dulu repo, source, target, baseline, dan judul; baru buat setelah permintaan eksplisit. Push adalah langkah terpisah yang juga butuh permintaan eksplisit.
- Baca status dari platform (`gh pr view` / `glab mr view`), bukan dari ingatan. Agen tidak approve dan tidak merge kecuali pengguna meminta eksplisit pada MR/PR itu.
- Saat status `AWAITING_APPROVAL`, daftar commit beku; hanya perbaikan review (dengan verifikasi ulang) yang masuk (riset §5.5.3).

## 6. Bukti uji

- Satu snapshot kode yang tidak berubah cukup diuji **sekali**; hasil yang masih valid dipakai ulang di tahap berikutnya. Kode berubah → ulangi hanya uji yang terdampak.
- Catat di deskripsi/aktivitas MR/PR (atau pipeline, atau `evidence/` change): cabang, SHA/snapshot, environment, perintah atau skenario, hasil, waktu, verifier. Jangan membuat berkas status di repo ini.
- Tiap tahap environment mencatat uji di environment-nya sendiri (hasil di develop tidak menggantikan staging).
- Verifikasi kode memakai perkakas repo ini (lihat AGENTS.md): `vp run check:changed` sebelum push, `vp test run <berkas>` saat iterasi, `vp run typecheck`.

## 7. Dilarang

- Push langsung ke `semanggi/develop`, `semanggi/staging`, `semanggi/master`; force-push; `--no-verify`; squash-merge MR/PR ke cabang environment; `git cherry-pick` tanpa `-x`.
- Membuat atau memakai local `master`/`main` sebagai sumber cabang; membuat cabang Semanggi tanpa prefiks `semanggi/`.
- Membuka MR/PR staging sebelum develop lulus, atau MR/PR produksi sebelum staging lulus.
- Menggunakan cabang `semanggi/…-dev/` atau `semanggi/…-stg/` sebagai source MR/PR produksi.
- Merge cabang promosi ke cabang promosi lain atau kembali ke cabang utama.
- Mengubah atau menghapus cabang/tag warisan upstream (`main`, `master`, `v*`) dari repo ini; mereka milik upstream.

## 8. Aktivasi hook

Repo ini tidak memakai `.githooks` Hub. Verifikasi sebelum commit dan push mengikuti AGENTS.md (`vp run check:changed`, dll.).
