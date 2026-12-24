'use strict';
/* QWARUNG — JavaScript.html
 * Alur data: klik > ubah data lokal seketika (Optimistic UI) > antrean di perangkat > kirim batch di latar
 * > server membalas hanya baris yang berubah (delta). Pindah menu tidak pernah memanggil server. */

/* ===== MESIN BISNIS QWARUNG (blok ini IDENTIK di Kode.gs dan JavaScript.html) =====
 * Server menjalankannya di atas Google Sheets, browser menjalankannya di atas salinan
 * lokal (Optimistic UI). Bila mengubah aturan, ubah di KEDUA berkas.
 */
var IZIN_ = {
  'transaksi.buat': ['admin', 'kasir'], 'retur.buat': ['admin'],
  'produk.simpan': ['admin'], 'produk.hapus': ['admin'], 'produk.aktif': ['admin'], 'produk.impor': ['admin'], 'produk.hapus_contoh': ['admin'],
  'stok.ubah': ['admin', 'gudang'],
  'pelanggan.simpan': ['admin', 'kasir'], 'pelanggan.hapus': ['admin'],
  'piutang.bayar': ['admin', 'kasir'], 'dompet.mutasi': ['admin'],
  'shift.buka': ['admin', 'kasir'], 'shift.tutup': ['admin', 'kasir'],
  'diskon.simpan': ['admin'], 'diskon.hapus': ['admin'],
  'pesanan.status': ['admin', 'kasir'], 'pengaturan.simpan': ['admin']
};
var KUNCI_PENGATURAN_ = ['nama_toko', 'alamat', 'telepon', 'header_struk', 'footer_struk', 'ukuran_printer', 'tarif_pajak', 'qris_url', 'toko_online_buka', 'hari_kedaluwarsa', 'wa_pemilik', 'email_notif', 'kategori'];

function angka_(v) { var n = Number(v); return isFinite(n) ? n : 0; }
function bulat_(v) { return Math.round(angka_(v)); }
function qty_(v) { return Math.round(angka_(v) * 1000) / 1000; }
function teks_(v, maks) { return String(v === undefined || v === null ? '' : v).trim().slice(0, maks || 200); }
function gagal_(pesan) { var e = new Error(pesan); e.bisnis = true; throw e; }
function normalWa_(v) {
  var s = String(v || '').replace(/[^0-9]/g, '');
  if (s.indexOf('62') === 0) s = '0' + s.slice(2);
  else if (s.charAt(0) === '8') s = '0' + s;
  return s.slice(0, 15);
}
function levelOtomatis_(p, qty) {
  return angka_(p.harga_grosir) > 0 && angka_(p.min_qty_grosir) > 0 && angka_(qty) >= angka_(p.min_qty_grosir) ? 'grosir' : 'eceran';
}
function hargaLevel_(p, level) {
  return level === 'grosir' && angka_(p.harga_grosir) > 0 ? angka_(p.harga_grosir) : angka_(p.harga_eceran);
}
/** Satu-satunya rumus total: dipakai keranjang, struk, dan server. */
function hitungTotal_(items, diskonTransaksi, tarifPajak) {
  var subtotal = 0;
  var baris = items.map(function (i) {
    var kotor = bulat_(angka_(i.qty) * angka_(i.harga_satuan));
    var dis = Math.min(kotor, Math.max(0, bulat_(i.diskon_item)));
    subtotal += kotor - dis;
    return { kotor: kotor, diskon_item: dis, subtotal: kotor - dis };
  });
  var diskon = Math.min(subtotal, Math.max(0, bulat_(diskonTransaksi)));
  var pajak = bulat_((subtotal - diskon) * Math.max(0, angka_(tarifPajak)) / 100);
  return { baris: baris, subtotal: subtotal, diskon: diskon, pajak: pajak, total: subtotal - diskon + pajak };
}

function catatDompet_(tx, id, dompet, jenis, nominal, referensi, idShift) {
  if (!(nominal > 0)) return;
  tx.tambah('Mutasi_Dompet', { id: id, tanggal: tx.waktu, id_dompet: dompet, jenis: jenis, nominal: nominal, referensi: referensi, id_shift: idShift || '', user: tx.user });
  var d = tx.cari('Dompet', dompet);
  if (d) tx.ubah('Dompet', d, { saldo: angka_(d.saldo) + (jenis === 'masuk' ? nominal : -nominal) });
}
/** Ubah stok + tulis Stok_Log. Stok TIDAK PERNAH negatif. Mengembalikan kekurangan (bila ada). */
function geserStok_(tx, id, p, jenis, delta, alasan) {
  var awal = qty_(p.stok), akhir = qty_(awal + delta), kurang = 0;
  if (akhir < 0) { kurang = -akhir; akhir = 0; }
  tx.ubah('Produk', p, { stok: akhir });
  tx.tambah('Stok_Log', { id: id, tanggal: tx.waktu, id_produk: p.id, nama_produk: p.nama, jenis: jenis, qty: qty_(Math.abs(akhir - awal)), stok_sebelum: awal, stok_sesudah: akhir,
    alasan: alasan + (kurang ? ' (SELISIH: stok tercatat kurang ' + kurang + ')' : ''), user: tx.user });
  if (kurang) tx.audit('stok.selisih', p.nama + ' kurang ' + kurang + ' saat ' + alasan);
  return kurang;
}
function hitungPiutangPelanggan_(tx, idPelanggan, selisih) {
  var c = tx.cari('Pelanggan', idPelanggan);
  if (c) tx.ubah('Pelanggan', c, { total_piutang: Math.max(0, angka_(c.total_piutang) + selisih) });
}
function shiftAktif_(tx, user) {
  return tx.saring('Shift', function (s) { return s.kasir === user && s.status === 'buka'; })[0];
}
function tanggalIso_(v) { var s = teks_(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; }

var MESIN_ = {
  'transaksi.buat': function (tx, p) {
    if (!/^TRX-[A-Z0-9-]{6,30}$/.test(p.id || '')) gagal_('Nomor transaksi tidak valid.');
    if (tx.ada('Transaksi', p.id)) return { duplikat: true };
    var items = p.items || [];
    if (!items.length) gagal_('Keranjang masih kosong.');
    if (items.length > 200) gagal_('Terlalu banyak baris dalam satu transaksi.');
    var metode = p.metode_bayar;
    if (['tunai', 'qris', 'kasbon'].indexOf(metode) < 0) gagal_('Metode bayar tidak dikenal.');
    var pelanggan = p.id_pelanggan ? tx.cari('Pelanggan', p.id_pelanggan) : null;
    if (metode === 'kasbon' && !pelanggan) gagal_('Kasbon wajib memilih pelanggan.');
    var siap = items.map(function (i) {
      var pr = tx.cari('Produk', i.id_produk), q = qty_(i.qty);
      if (!pr) gagal_('Produk "' + teks_(i.nama_produk, 60) + '" sudah tidak ada.');
      if (!(q > 0)) gagal_('Jumlah ' + pr.nama + ' harus lebih dari 0.');
      if (angka_(i.harga_satuan) < 0) gagal_('Harga tidak boleh negatif.');
      return { pr: pr, qty: q, level_harga: i.level_harga === 'grosir' ? 'grosir' : 'eceran', harga_satuan: bulat_(i.harga_satuan), diskon_item: i.diskon_item, catatan: teks_(i.catatan, 120) };
    });
    var h = hitungTotal_(siap, p.diskon_transaksi, tx.atur('tarif_pajak'));
    var dibayar = metode === 'tunai' ? bulat_(p.dibayar) : (metode === 'qris' ? h.total : 0);
    if (metode === 'tunai' && dibayar < h.total) gagal_('Uang diterima kurang dari total.');
    siap.forEach(function (s, n) {
      if (s.harga_satuan !== bulat_(hargaLevel_(s.pr, s.level_harga))) tx.audit('harga.berbeda', p.id + ': ' + s.pr.nama + ' dijual ' + s.harga_satuan + ', harga ' + s.level_harga + ' sekarang ' + hargaLevel_(s.pr, s.level_harga));
      tx.tambah('Transaksi_Item', { id: p.id + '-' + (n + 1), id_transaksi: p.id, id_produk: s.pr.id, nama_produk: s.pr.nama, qty: s.qty, level_harga: s.level_harga, harga_satuan: s.harga_satuan,
        diskon_item: h.baris[n].diskon_item, subtotal: h.baris[n].subtotal, harga_modal_saat_itu: angka_(s.pr.harga_modal), catatan: s.catatan, qty_retur: 0, modal_retur: 0 });
      geserStok_(tx, 'SL-' + p.id + '-' + (n + 1), s.pr, 'keluar', -s.qty, 'Penjualan ' + p.id);
    });
    var shift = shiftAktif_(tx, tx.user), idShift = shift ? shift.id : '';
    tx.tambah('Transaksi', { id: p.id, tanggal: tx.waktu, kasir: tx.user, id_shift: idShift, id_pelanggan: pelanggan ? pelanggan.id : '', nama_pelanggan: pelanggan ? pelanggan.nama : '',
      subtotal: h.subtotal, diskon_transaksi: h.diskon, pajak: h.pajak, total: h.total, metode_bayar: metode, status: metode === 'kasbon' ? 'belum_lunas' : 'lunas', sumber: 'kasir',
      dibayar: dibayar, kembalian: metode === 'tunai' ? dibayar - h.total : 0, catatan: teks_(p.catatan, 200), total_retur: 0 });
    if (metode === 'kasbon' && h.total > 0) {
      tx.tambah('Piutang', { id: 'PT-' + p.id, id_pelanggan: pelanggan.id, id_transaksi: p.id, tanggal: tx.waktu, nominal: h.total, terbayar: 0, sisa: h.total, jatuh_tempo: tanggalIso_(p.jatuh_tempo), status: 'belum_lunas' });
      hitungPiutangPelanggan_(tx, pelanggan.id, h.total);
    } else catatDompet_(tx, 'M-' + p.id, metode, 'masuk', h.total, 'Penjualan ' + p.id, idShift);
    return { id: p.id };
  },

  'retur.buat': function (tx, p) {
    if (tx.ada('Retur', p.id)) return { duplikat: true };
    var t = tx.cari('Transaksi', p.id_transaksi);
    if (!t) gagal_('Transaksi tidak ditemukan.');
    if (!teks_(p.alasan)) gagal_('Alasan retur wajib diisi.');
    var faktor = angka_(t.subtotal) > 0 ? angka_(t.total) / angka_(t.subtotal) : 0, nilai = 0, rinci = [];
    var semua = tx.saring('Transaksi_Item', function (i) { return i.id_transaksi === t.id; }), habis = true, pilih = {};
    (p.items || []).forEach(function (x) { pilih[x.id_item] = qty_(x.qty); });
    semua.forEach(function (i) {
      var q = pilih[i.id] || 0, sisa = qty_(angka_(i.qty) - angka_(i.qty_retur));
      if (q < 0 || q > sisa) gagal_('Jumlah retur ' + i.nama_produk + ' melebihi yang dibeli.');
      if (q < sisa) habis = false;
      if (!q) return;
      nilai += angka_(i.subtotal) * q / angka_(i.qty) * faktor;
      rinci.push({ nama: i.nama_produk, qty: q });
    });
    if (!rinci.length) gagal_('Pilih minimal satu barang yang diretur.');
    nilai = habis ? angka_(t.total) - angka_(t.total_retur) : Math.min(bulat_(nilai), angka_(t.total) - angka_(t.total_retur));
    semua.forEach(function (i, n) {
      var q = pilih[i.id] || 0;
      if (!q) return;
      tx.ubah('Transaksi_Item', i, { qty_retur: qty_(angka_(i.qty_retur) + q), modal_retur: angka_(i.modal_retur) + (p.kembali_stok ? bulat_(angka_(i.harga_modal_saat_itu) * q) : 0) });
      var pr = tx.cari('Produk', i.id_produk);
      if (p.kembali_stok && pr) geserStok_(tx, 'SL-' + p.id + '-' + (n + 1), pr, 'masuk', q, 'Retur ' + t.id);
    });
    tx.ubah('Transaksi', t, { total_retur: angka_(t.total_retur) + nilai });
    var tunai = nilai, pt = tx.cari('Piutang', 'PT-' + t.id);
    if (pt) {
      var potong = Math.min(nilai, angka_(pt.sisa));
      tunai = nilai - potong;
      if (potong > 0) {
        var sisaBaru = angka_(pt.sisa) - potong;
        tx.ubah('Piutang', pt, { nominal: angka_(pt.nominal) - potong, sisa: sisaBaru, status: sisaBaru > 0 ? 'belum_lunas' : 'lunas' });
        if (sisaBaru <= 0) tx.ubah('Transaksi', t, { status: 'lunas' });
        hitungPiutangPelanggan_(tx, pt.id_pelanggan, -potong);
      }
    }
    var dompet = p.dompet === 'qris' ? 'qris' : 'tunai', sh = shiftAktif_(tx, tx.user);
    catatDompet_(tx, 'M-' + p.id, dompet, 'keluar', tunai, 'Retur ' + t.id, sh ? sh.id : '');
    tx.tambah('Retur', { id: p.id, tanggal: tx.waktu, id_transaksi: t.id, item: JSON.stringify(rinci), nominal: nilai, uang_kembali: tunai, dompet: dompet, kembali_stok: !!p.kembali_stok, alasan: teks_(p.alasan), user: tx.user });
    tx.audit('retur.buat', t.id + ' senilai ' + nilai + ': ' + teks_(p.alasan));
    return { nilai: nilai };
  },

  'produk.simpan': function (tx, p) {
    var d = rapikanProduk_(p), lama = tx.cari('Produk', p.id);
    cekProduk_(tx, d, p.id);
    if (lama) {
      ['harga_modal', 'harga_eceran', 'harga_grosir'].forEach(function (k) {
        if (angka_(lama[k]) !== d[k]) tx.audit('produk.harga', d.nama + ' ' + k + ': ' + angka_(lama[k]) + ' > ' + d[k]);
      });
      tx.ubah('Produk', lama, d);
    } else {
      if (!/^P-[A-Za-z0-9-]{4,30}$/.test(p.id || '')) gagal_('ID produk tidak valid.');
      var awal = qty_(p.stok);
      if (awal < 0) gagal_('Stok awal tidak boleh negatif.');
      d.id = p.id; d.stok = 0; d.aktif = true;
      var baru = tx.tambah('Produk', d);
      if (awal > 0) geserStok_(tx, 'SL-' + p.id + '-0', baru, 'masuk', awal, 'Stok awal');
    }
    return { id: p.id };
  },
  'produk.aktif': function (tx, p) {
    var d = tx.cari('Produk', p.id);
    if (!d) gagal_('Produk tidak ditemukan.');
    tx.ubah('Produk', d, { aktif: !!p.aktif });
  },
  'produk.hapus': function (tx, p) {
    var d = tx.cari('Produk', p.id);
    if (!d) return { duplikat: true };
    tx.audit('produk.hapus', d.nama + ' (sisa stok ' + d.stok + ')');
    tx.hapus('Produk', d);
  },
  'produk.hapus_contoh': function (tx) {
    var r = tx.saring('Produk', function (x) { return String(x.id).indexOf('P-CTH-') === 0; });
    r.forEach(function (x) { tx.hapus('Produk', x); });
    tx.audit('produk.hapus_contoh', r.length + ' produk contoh dihapus');
  },
  /** Impor idempoten: cocok barcode, lalu nama. Stok hanya dipakai untuk produk BARU. */
  'produk.impor': function (tx, p) {
    var baris = p.baris || [], peta = {}, n = { baru: 0, ubah: 0 };
    if (baris.length > 500) gagal_('Maksimal 500 baris per kiriman.');
    tx.saring('Produk', function (x) { if (x.barcode) peta['b' + x.barcode] = x; peta['n' + String(x.nama).toLowerCase()] = x; return false; });
    baris.forEach(function (b, i) {
      var d = rapikanProduk_(b);
      if (!b.id || !d.nama || d.harga_eceran < 0 || d.harga_modal < 0 || d.harga_grosir < 0) gagal_('Baris "' + (d.nama || i + 1) + '" tidak valid.');
    });
    baris.forEach(function (b) {
      var d = rapikanProduk_(b), lama = (d.barcode && peta['b' + d.barcode]) || peta['n' + d.nama.toLowerCase()];
      if (lama) {
        var f = {}; // kolom yang kosong/tidak ada di berkas TIDAK menimpa data lama
        Object.keys(d).forEach(function (k) { if (b[k] !== undefined && b[k] !== '' && d[k] !== '') f[k] = d[k]; });
        tx.ubah('Produk', lama, f); n.ubah++;
      } else {
        d.id = b.id; d.stok = 0; d.aktif = true;
        var baru = tx.tambah('Produk', d);
        if (qty_(b.stok) > 0) geserStok_(tx, 'SL-' + b.id + '-0', baru, 'masuk', qty_(b.stok), 'Stok awal (impor)');
        if (d.barcode) peta['b' + d.barcode] = baru;
        peta['n' + d.nama.toLowerCase()] = baru; n.baru++;
      }
    });
    tx.audit('produk.impor', n.baru + ' baru, ' + n.ubah + ' diperbarui');
    return n;
  },

  'stok.ubah': function (tx, p) {
    if (tx.ada('Stok_Log', p.id)) return { duplikat: true };
    var d = tx.cari('Produk', p.id_produk), q = qty_(p.qty), alasan = teks_(p.alasan);
    if (!d) gagal_('Produk tidak ditemukan.');
    if (['masuk', 'keluar', 'opname', 'penyesuaian'].indexOf(p.jenis) < 0) gagal_('Jenis perubahan stok tidak dikenal.');
    if (p.jenis !== 'masuk' && !alasan) gagal_('Alasan wajib diisi.');
    if (p.jenis !== 'penyesuaian' && q < 0) gagal_('Jumlah tidak boleh negatif.');
    if (p.jenis !== 'opname' && !q) gagal_('Jumlah harus diisi.');
    var delta = p.jenis === 'masuk' ? q : p.jenis === 'keluar' ? -q : p.jenis === 'opname' ? q - angka_(d.stok) : q;
    if (angka_(d.stok) + delta < 0) gagal_('Stok ' + d.nama + ' hanya ' + d.stok + '.');
    geserStok_(tx, p.id, d, p.jenis, delta, alasan || 'Stok masuk');
    var f = {}, ed = tanggalIso_(p.tgl_kedaluwarsa);
    if (ed) f.tgl_kedaluwarsa = ed;
    if (p.jenis === 'masuk' && tx.peran === 'admin' && angka_(p.harga_modal) > 0 && angka_(p.harga_modal) !== angka_(d.harga_modal)) {
      tx.audit('produk.harga', d.nama + ' harga_modal: ' + angka_(d.harga_modal) + ' > ' + bulat_(p.harga_modal));
      f.harga_modal = bulat_(p.harga_modal);
    }
    var kini = tx.cari('Produk', p.id_produk);
    if (ed || f.harga_modal) tx.ubah('Produk', kini, f);
    if (p.jenis !== 'masuk') tx.audit('stok.' + p.jenis, d.nama + ' ' + (delta >= 0 ? '+' : '') + qty_(delta) + ': ' + alasan);
  },

  'pelanggan.simpan': function (tx, p) {
    var d = { nama: teks_(p.nama, 80), no_wa: normalWa_(p.no_wa), alamat: teks_(p.alamat, 200) };
    if (!d.nama) gagal_('Nama pelanggan wajib diisi.');
    if (d.no_wa && !/^0\d{8,14}$/.test(d.no_wa)) gagal_('Nomor WhatsApp tidak valid.');
    var lama = tx.cari('Pelanggan', p.id);
    if (lama) tx.ubah('Pelanggan', lama, d);
    else { d.id = teks_(p.id, 40); d.total_piutang = 0; tx.tambah('Pelanggan', d); }
  },
  'pelanggan.hapus': function (tx, p) {
    var d = tx.cari('Pelanggan', p.id);
    if (!d) return { duplikat: true };
    if (angka_(d.total_piutang) > 0) gagal_(d.nama + ' masih punya kasbon, tidak bisa dihapus.');
    tx.audit('pelanggan.hapus', d.nama);
    tx.hapus('Pelanggan', d);
  },

  'piutang.bayar': function (tx, p) {
    if (tx.ada('Piutang_Bayar', p.id)) return { duplikat: true };
    var pt = tx.cari('Piutang', p.id_piutang), n = bulat_(p.nominal);
    if (!pt) gagal_('Data kasbon tidak ditemukan.');
    if (!(n > 0)) gagal_('Nominal harus lebih dari 0.');
    if (n > angka_(pt.sisa)) gagal_('Nominal melebihi sisa kasbon.');
    var m = p.metode === 'qris' ? 'qris' : 'tunai', sisa = angka_(pt.sisa) - n, sh = shiftAktif_(tx, tx.user);
    tx.tambah('Piutang_Bayar', { id: p.id, id_piutang: pt.id, tanggal: tx.waktu, nominal: n, metode: m, user: tx.user });
    tx.ubah('Piutang', pt, { terbayar: angka_(pt.terbayar) + n, sisa: sisa, status: sisa > 0 ? 'belum_lunas' : 'lunas' });
    if (sisa <= 0) { var t = tx.cari('Transaksi', pt.id_transaksi); if (t) tx.ubah('Transaksi', t, { status: 'lunas' }); }
    hitungPiutangPelanggan_(tx, pt.id_pelanggan, -n);
    catatDompet_(tx, 'M-' + p.id, m, 'masuk', n, 'Bayar kasbon ' + pt.id_transaksi, sh ? sh.id : '');
  },

  'dompet.mutasi': function (tx, p) {
    if (tx.ada('Mutasi_Dompet', p.id)) return { duplikat: true };
    var n = bulat_(p.nominal), sh = shiftAktif_(tx, tx.user);
    if (!(n > 0)) gagal_('Nominal harus lebih dari 0.');
    if (!teks_(p.referensi)) gagal_('Keterangan wajib diisi.');
    if (['tunai', 'qris'].indexOf(p.id_dompet) < 0) gagal_('Dompet tidak dikenal.');
    catatDompet_(tx, p.id, p.id_dompet, p.jenis === 'keluar' ? 'keluar' : 'masuk', n, teks_(p.referensi), sh ? sh.id : '');
    tx.audit('dompet.mutasi', p.jenis + ' ' + n + ' ' + p.id_dompet + ': ' + teks_(p.referensi));
  },

  'shift.buka': function (tx, p) {
    if (tx.ada('Shift', p.id)) return { duplikat: true };
    if (shiftAktif_(tx, tx.user)) gagal_('Masih ada shift yang terbuka.');
    if (angka_(p.modal_awal) < 0) gagal_('Modal awal tidak boleh negatif.');
    tx.tambah('Shift', { id: teks_(p.id, 40), kasir: tx.user, waktu_buka: tx.waktu, waktu_tutup: '', modal_awal: bulat_(p.modal_awal), total_sistem: 0, uang_fisik: 0, selisih: 0, status: 'buka', catatan: '' });
  },
  'shift.tutup': function (tx, p) {
    var s = tx.cari('Shift', p.id);
    if (!s) gagal_('Shift tidak ditemukan.');
    if (s.status !== 'buka') return { duplikat: true };
    if (s.kasir !== tx.user && tx.peran !== 'admin') gagal_('Hanya bisa menutup shift sendiri.');
    if (p.uang_fisik === '' || angka_(p.uang_fisik) < 0) gagal_('Uang fisik belum diisi.');
    var sistem = kasShift_(tx, s), fisik = bulat_(p.uang_fisik), beda = fisik - sistem;
    tx.ubah('Shift', s, { waktu_tutup: tx.waktu, total_sistem: sistem, uang_fisik: fisik, selisih: beda, status: 'tutup', catatan: teks_(p.catatan) });
    catatDompet_(tx, 'M-' + s.id, 'tunai', beda > 0 ? 'masuk' : 'keluar', Math.abs(beda), 'Selisih tutup kasir ' + s.kasir, '');
    if (beda) tx.audit('shift.selisih', s.kasir + ' selisih ' + beda);
    return { selisih: beda };
  },

  'diskon.simpan': function (tx, p) {
    var d = { nama: teks_(p.nama, 60), jenis: p.jenis === 'nominal' ? 'nominal' : 'persen', nilai: angka_(p.nilai), min_belanja: bulat_(p.min_belanja), mulai: tanggalIso_(p.mulai), selesai: tanggalIso_(p.selesai), aktif: p.aktif !== false };
    if (!d.nama) gagal_('Nama diskon wajib diisi.');
    if (!(d.nilai > 0) || (d.jenis === 'persen' && d.nilai > 100)) gagal_('Nilai diskon tidak valid.');
    if (d.mulai && d.selesai && d.selesai < d.mulai) gagal_('Tanggal selesai mendahului tanggal mulai.');
    var lama = tx.cari('Diskon', p.id);
    if (lama) tx.ubah('Diskon', lama, d); else { d.id = teks_(p.id, 40); tx.tambah('Diskon', d); }
  },
  'diskon.hapus': function (tx, p) { var d = tx.cari('Diskon', p.id); if (d) tx.hapus('Diskon', d); },

  /** baru > diproses (stok dipotong) > diantar > selesai (jadi transaksi). Batal mengembalikan stok. */
  'pesanan.status': function (tx, p) {
    var o = tx.cari('Pesanan_Online', p.id);
    if (!o) gagal_('Pesanan tidak ditemukan.');
    if (o.status === p.status) return { duplikat: true };
    var boleh = { baru: ['diproses', 'batal'], diproses: ['diantar', 'batal'], diantar: ['selesai', 'batal'] }[o.status] || [];
    if (boleh.indexOf(p.status) < 0) gagal_('Pesanan ' + o.id + ' sudah berstatus ' + o.status + '.');
    var items = JSON.parse(o.item || '[]');
    if (p.status === 'diproses') {
      var butuh = {};
      items.forEach(function (i) { butuh[i.id_produk] = qty_((butuh[i.id_produk] || 0) + i.qty); });
      Object.keys(butuh).forEach(function (id) {
        var pr = tx.cari('Produk', id);
        if (!pr) gagal_('Ada produk yang sudah dihapus.');
        if (angka_(pr.stok) < butuh[id]) gagal_('Stok ' + pr.nama + ' tidak cukup (sisa ' + pr.stok + ').');
      });
      items.forEach(function (i, n) { geserStok_(tx, 'SL-' + o.id + '-' + (n + 1), tx.cari('Produk', i.id_produk), 'keluar', -i.qty, 'Pesanan ' + o.id); });
    } else if (p.status === 'batal' && o.status !== 'baru') {
      items.forEach(function (i, n) { var pr = tx.cari('Produk', i.id_produk); if (pr) geserStok_(tx, 'SL-' + o.id + '-B' + (n + 1), pr, 'masuk', i.qty, 'Batal pesanan ' + o.id); });
    } else if (p.status === 'selesai') {
      var sh = shiftAktif_(tx, tx.user), idT = 'TRX-' + o.id, sub = 0;
      items.forEach(function (i, n) {
        var pr = tx.cari('Produk', i.id_produk) || {}, st = bulat_(i.qty * i.harga);
        sub += st;
        tx.tambah('Transaksi_Item', { id: idT + '-' + (n + 1), id_transaksi: idT, id_produk: i.id_produk, nama_produk: i.nama, qty: i.qty, level_harga: i.level || 'eceran', harga_satuan: i.harga, diskon_item: 0, subtotal: st, harga_modal_saat_itu: angka_(pr.harga_modal), catatan: '', qty_retur: 0, modal_retur: 0 });
      });
      tx.tambah('Transaksi', { id: idT, tanggal: tx.waktu, kasir: tx.user, id_shift: sh ? sh.id : '', id_pelanggan: '', nama_pelanggan: o.nama, subtotal: sub, diskon_transaksi: 0, pajak: 0, total: sub, metode_bayar: 'tunai', status: 'lunas', sumber: 'online', dibayar: sub, kembalian: 0, catatan: 'Pesanan ' + o.id, total_retur: 0 });
      catatDompet_(tx, 'M-' + idT, 'tunai', 'masuk', sub, 'COD ' + o.id, sh ? sh.id : '');
    }
    tx.ubah('Pesanan_Online', o, { status: p.status });
  },

  'pengaturan.simpan': function (tx, p) {
    KUNCI_PENGATURAN_.forEach(function (k) {
      if (p[k] === undefined) return;
      var v = teks_(p[k], 500);
      if (k === 'tarif_pajak' && !(angka_(v) >= 0 && angka_(v) <= 100)) gagal_('Tarif pajak harus 0 sampai 100.');
      if (k === 'ukuran_printer') v = v === '80' ? '80' : '58';
      if (k === 'wa_pemilik') v = normalWa_(v);
      var lama = tx.cari('Pengaturan', k);
      if (lama) { if (String(lama.nilai) !== v) tx.ubah('Pengaturan', lama, { nilai: v }); }
      else tx.tambah('Pengaturan', { id: k, nilai: v });
    });
    tx.audit('pengaturan.simpan', Object.keys(p).join(', '));
  }
};
function kasShift_(tx, s) {
  var n = angka_(s.modal_awal);
  tx.saring('Mutasi_Dompet', function (m) {
    if (m.id_shift === s.id && m.id_dompet === 'tunai') n += m.jenis === 'masuk' ? angka_(m.nominal) : -angka_(m.nominal);
    return false;
  });
  return n;
}
function rapikanProduk_(p) {
  return { barcode: teks_(p.barcode, 40).replace(/\s/g, ''), nama: teks_(p.nama, 100), kategori: teks_(p.kategori, 40) || 'Lainnya', satuan: teks_(p.satuan, 20) || 'pcs',
    harga_modal: bulat_(p.harga_modal), harga_eceran: bulat_(p.harga_eceran), harga_grosir: bulat_(p.harga_grosir), min_qty_grosir: qty_(p.min_qty_grosir), stok_min: qty_(p.stok_min),
    lokasi_gudang: teks_(p.lokasi_gudang, 40), tgl_kedaluwarsa: tanggalIso_(p.tgl_kedaluwarsa), url_foto: /^https:\/\//.test(p.url_foto || '') ? teks_(p.url_foto, 400) : '' };
}
function cekProduk_(tx, d, id) {
  if (!d.nama) gagal_('Nama produk wajib diisi.');
  if (d.harga_modal < 0 || d.harga_eceran < 0 || d.harga_grosir < 0) gagal_('Harga tidak boleh negatif.');
  if (d.barcode && tx.saring('Produk', function (x) { return x.barcode === d.barcode && x.id !== id; }).length) gagal_('Barcode ' + d.barcode + ' sudah dipakai produk lain.');
}
function jalankanAksi_(tx, aksi, p) {
  if (!Object.prototype.hasOwnProperty.call(MESIN_, aksi)) gagal_('Aksi tidak dikenal.');
  if (IZIN_[aksi].indexOf(tx.peran) < 0) gagal_('Peran Anda tidak diizinkan melakukan ini.');
  return MESIN_[aksi](tx, p || {}) || {};
}
/* ===== AKHIR MESIN BISNIS ===== */

/* ==================== UTILITAS ==================== */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const esc = v => String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ik = (n, k) => '<svg class="ik ' + (k || '') + '" aria-hidden="true"><use href="#i-' + n + '"/></svg>';
const fAngka = n => { const [a, b] = String(Math.round(Math.abs(angka_(n)) * 1000) / 1000).split('.'); return (angka_(n) < 0 ? '-' : '') + a.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (b ? ',' + b : ''); };
const rp = n => (n < 0 ? '-' : '') + 'Rp' + fAngka(Math.abs(Math.round(angka_(n))));
const dariUang = s => Number(String(s || '').replace(/[^0-9]/g, '')) || 0;
const dariQty = s => qty_(String(s || '').replace(',', '.'));
const dua = n => String(n).padStart(2, '0');
const tglStr = d => d.getFullYear() + '-' + dua(d.getMonth() + 1) + '-' + dua(d.getDate());
const kini = () => { const d = new Date(); return tglStr(d) + ' ' + dua(d.getHours()) + ':' + dua(d.getMinutes()) + ':' + dua(d.getSeconds()); };
const hariIni = g => { const d = new Date(); d.setDate(d.getDate() + (g || 0)); return tglStr(d); };
const BLN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const fTgl = s => s ? Number(s.slice(8, 10)) + ' ' + BLN[Number(s.slice(5, 7)) - 1] + ' ' + s.slice(0, 4) : '-';
const fJam = s => s ? fTgl(s) + ' ' + s.slice(11, 16) : '-';
const lalu = s => { const m = Math.max(0, Math.round((Date.now() - new Date(s.replace(' ', 'T'))) / 60000)); return m < 1 ? 'baru saja' : m < 60 ? m + ' mnt lalu' : m < 1440 ? Math.floor(m / 60) + ' jam lalu' : Math.floor(m / 1440) + ' hari lalu'; };
const acak = n => { const a = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ', b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => a[x % 32]).join(''); };
const idBaru = awal => awal + '-' + hariIni().slice(2).replace(/-/g, '') + '-' + acak(6);
const jumlah = (a, f) => a.reduce((n, x) => n + angka_(f(x)), 0);
const tunda = (f, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => f(...a), ms); }; };
const LS = {
  g(k, d) { try { const v = localStorage.getItem('qw_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  s(k, v) { try { v === null ? localStorage.removeItem('qw_' + k) : localStorage.setItem('qw_' + k, JSON.stringify(v)); return true; } catch (e) { return false; } }
};
/* IndexedDB menyimpan salinan data agar aplikasi langsung tampil tanpa menunggu server. */
const IDB = {
  buka() { return this.p || (this.p = new Promise(ok => { try { const r = indexedDB.open('qwarung', 1); r.onupgradeneeded = () => r.result.createObjectStore('t'); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); } catch (e) { ok(null); } })); },
  async semua() { const d = await this.buka(); if (!d) return {}; return new Promise(ok => { const o = {}, c = d.transaction('t').objectStore('t').openCursor(); c.onsuccess = () => { const x = c.result; if (x) { o[x.key] = x.value; x.continue(); } else ok(o); }; c.onerror = () => ok({}); }); },
  async simpan(k, v) { const d = await this.buka(); if (d) try { d.transaction('t', 'readwrite').objectStore('t').put(v, k); } catch (e) { } },
  async kosong() { const d = await this.buka(); if (d) return new Promise(ok => { const t = d.transaction('t', 'readwrite'); t.objectStore('t').clear(); t.oncomplete = t.onerror = () => ok(); }); }
};

/* ==================== STATE ==================== */
const S = {
  user: null, token: '', db: {}, arr: {}, ver: {}, undo: [], antre: LS.g('antre', []), gagal: LS.g('gagal', []), jalan: false, lagi: false, galat: 0, siap: {},
  hal: '', riwayat: [], kotor: new Set(), tbl: {}, saring: {}, kj: LS.g('kj', null) || { items: [], diskon: null, catatan: '' }, level: 'auto', kat: '', cariK: '', tampil: LS.g('tampil', 'grid'), nGrid: 60,
  printer: LS.g('printer', 'peramban'), rentang: {}
};
const T = n => S.arr[n] || (S.arr[n] = S.db[n] ? [...S.db[n].values()] : []);
const ambil = (n, id) => S.db[n] && S.db[n].get(id);
const atur = k => (ambil('Pengaturan', k) || {}).nilai || '';
const adalah = (...p) => S.user && p.includes(S.user.peran);

/* ==================== TRANSPORT ==================== */
const DI_GAS = typeof google !== 'undefined' && google.script && google.script.run;
/* Versi PWA: satu alamat aplikasi untuk semua warung. Tiap perangkat menyimpan ID warungnya sendiri,
 * dan hanya boleh tersambung ke script.google.com. */
const ID_WARUNG = s => { const t = String(s || '').trim(), m = t.match(/^https:\/\/script\.google\.com\/(?:a\/)?macros\/(?:[^/]+\/)?s\/([\w-]{20,200})\/exec(?:[?#].*)?$/); return m ? m[1] : /^[\w-]{20,200}$/.test(t) ? t : ''; };
const API_TETAP = !DI_GAS && /^(https:|\/)/.test(window.QW_API || '') ? window.QW_API : '';
const idWarung = () => S.idToko || LS.g('warung', '');
const alamatApi = () => API_TETAP || 'https://script.google.com/macros/s/' + idWarung() + '/exec';
const perluSambung = () => !DI_GAS && !API_TETAP && !LS.g('warung', '');
function panggil(a, p, batas) {
  const isi = JSON.stringify({ a, p, t: S.token });
  const kirim = DI_GAS
    ? new Promise((ok, no) => google.script.run.withSuccessHandler(ok).withFailureHandler(no).api(isi))
    : fetch(alamatApi(), { method: 'POST', body: isi, redirect: 'follow' }).then(r => r.text());
  return Promise.race([kirim, new Promise((_, no) => setTimeout(() => no(new Error('Server lama merespons.')), batas || 60000))])
    .catch(e => { throw Object.assign(new Error('Tidak bisa terhubung ke server. Periksa internet Anda.'), { code: 'JARING', asal: e }); })
    .then(t => {
      let r; try { r = JSON.parse(t); } catch (e) { throw Object.assign(new Error('Jawaban server tidak terbaca.'), { code: 'JARING' }); }
      if (!r.success) throw Object.assign(new Error(r.message), { code: r.code });
      return r.data;
    });
}

/* ==================== DATA LOKAL, ANTREAN, SINKRON ==================== */
function txLokal(op) {
  const sentuh = n => { S.arr[n] = null; };
  return {
    user: op.user, peran: op.peran, waktu: op.waktu,
    cari: (n, id) => S.db[n] && S.db[n].get(id), saring: (n, f) => T(n).filter(f), ada: (n, id) => !!(S.db[n] && S.db[n].has(id)),
    tambah(n, o) { const m = S.db[n]; if (m) { const l = m.get(o.id); m.set(o.id, o); sentuh(n); S.undo.push(() => { l ? m.set(o.id, l) : m.delete(o.id); sentuh(n); }); } return o; },
    ubah(n, o, f) { const l = {}; for (const k in f) l[k] = o[k]; Object.assign(o, f); S.undo.push(() => Object.assign(o, l)); },
    hapus(n, o) { const m = S.db[n]; if (m) { m.delete(o.id); sentuh(n); S.undo.push(() => { m.set(o.id, o); sentuh(n); }); } },
    atur, audit() { }
  };
}
function mundur(sampai) { while (S.undo.length > sampai) S.undo.pop()(); }
/** Jalankan aksi di layar SEKARANG, kirim ke server belakangan. Mengembalikan false bila aturan menolak. */
function jalankan(aksi, p, diam) {
  const op = { id: acak(10), aksi, p, waktu: kini(), user: S.user.username, peran: S.user.peran }, tanda = S.undo.length;
  try { jalankanAksi_(txLokal(op), aksi, JSON.parse(JSON.stringify(p))); }
  catch (e) { mundur(tanda); if (!e.bisnis) console.error(e); if (!diam) toast(e.message, 'm'); return false; }
  S.antre.push(op);
  if (!LS.s('antre', S.antre)) toast('Penyimpanan perangkat penuh. Jangan tutup aplikasi sebelum tersinkron.', 'm');
  segarkan(); kirimSegera();
  return true;
}
function putarUlang() { S.antre.forEach(op => { const m = S.undo.length; try { jalankanAksi_(txLokal(op), op.aksi, JSON.parse(JSON.stringify(op.p))); } catch (e) { mundur(m); } }); }
function gabung(data, sementara) {
  const kena = [];
  for (const n in data) {
    const d = data[n]; let m = S.db[n];
    if (!m || d.penuh) { m = S.db[n] = new Map(); if (S.rentang) S.rentang = {}; }
    d.r.forEach(r => { const o = {}; d.k.forEach((k, i) => o[k] = r[i]); m.set(o.id, o); });
    S.arr[n] = null; if (d.v) S.ver[n] = d.v; kena.push(n);
  }
  if (kena.length && !sementara) {
    const batas = hariIni(-35), waktu = { Transaksi: 1, Mutasi_Dompet: 1, Stok_Log: 1 };
    kena.forEach(n => IDB.simpan(n, waktu[n] ? T(n).filter(o => o.tanggal >= batas) : T(n)));
    IDB.simpan('_ver', { ...S.ver });
  }
  return kena;
}
const kirimSegera = tunda(() => sinkron(), 250);
async function sinkron() {
  if (!S.user) return;
  if (S.jalan) { S.lagi = true; return; }
  S.jalan = true; gambarJaring();
  const milik = S.antre.filter(o => o.user === S.user.username), ops = milik.slice(0, S.galat >= 3 ? 1 : 25), token = S.token;
  try {
    const r = await panggil('sinkron', { ver: S.ver, ops: ops.map(({ id, aksi, p, waktu }) => ({ id, aksi, p, waktu })) });
    if (token !== S.token || !S.user) return;
    S.galat = 0; S.siap = r.siap || S.siap; S.putus = false; S.terakhir = Date.now();
    mundur(0);
    const usai = {}; r.hasil.forEach(h => usai[h.id] = h);
    const tolak = r.hasil.filter(h => !h.ok);
    tolak.forEach(h => { const op = S.antre.find(o => o.id === h.id); if (op) S.gagal.push({ ...op, pesan: h.pesan }); });
    S.antre = S.antre.filter(o => !usai[o.id]); LS.s('antre', S.antre);
    if (tolak.length) { LS.s('gagal', S.gagal); toast(tolak[0].pesan + ' Lihat di notifikasi.', 'm'); }
    const pesananLama = new Set(T('Pesanan_Online').map(o => o.id)), punyaPesanan = !!S.db.Pesanan_Online;
    const kena = gabung(r.data);
    putarUlang();
    if (kena.length || ops.length) segarkan();
    const baru = punyaPesanan ? T('Pesanan_Online').filter(o => o.status === 'baru' && !pesananLama.has(o.id)) : [];
    if (baru.length) { toast(baru.length + ' pesanan online baru masuk'); bunyi(); }
    if (S.antre.some(o => o.user === S.user.username)) S.lagi = true;
  } catch (e) {
    if (e.code === 'SESI') { S.jalan = false; return keluar('Sesi berakhir. Silakan masuk lagi, data yang belum terkirim tetap aman.'); }
    if (e.code === 'JARING') S.putus = true;
    else if (e.code !== 'SIBUK') {
      S.galat++;
      if (S.galat >= 6 && ops.length === 1) { mundur(0); S.gagal.push({ ...ops[0], pesan: e.message }); S.antre = S.antre.filter(o => o.id !== ops[0].id); LS.s('antre', S.antre); LS.s('gagal', S.gagal); putarUlang(); S.galat = 0; segarkan(); }
    }
    clearTimeout(S.ulang); S.ulang = setTimeout(sinkron, S.putus ? 15000 : 4000);
  } finally { S.jalan = false; gambarJaring(); if (S.lagi) { S.lagi = false; if (!S.putus) setTimeout(sinkron, 30); } }
}
function gambarJaring() {
  const el = $('#jaring'); if (!el) return;
  const n = S.antre.length, putus = !navigator.onLine || S.putus;
  el.className = 'jaring' + (putus ? ' putus' : n ? ' antre' : '') + (S.jalan && n ? ' jalan' : '');
  el.innerHTML = ik(putus ? 'wifi-off' : n ? 'sync' : 'wifi') + '<span>' + (putus ? 'Offline' + (n ? ' • ' + n : '') : n ? 'Mengirim ' + n : 'Online') + '</span>';
  el.setAttribute('aria-label', putus ? 'Offline, ' + n + ' antrean' : n ? n + ' antrean sinkron' : 'Online, semua tersimpan');
}
addEventListener('online', () => { S.putus = false; gambarJaring(); sinkron(); });
addEventListener('offline', gambarJaring);
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.user && Date.now() - (S.terakhir || 0) > 20000) sinkron(); });
setInterval(() => { if (!document.hidden && S.user) sinkron(); }, 45000);
addEventListener('beforeunload', e => { if (S.jalan && S.antre.length) { e.preventDefault(); } });

/* ==================== TOAST, DIALOG ==================== */
function toast(pesan, jenis) {
  const d = document.createElement('div'); d.className = 'tst ' + (jenis || '');
  d.innerHTML = ik(jenis === 'm' ? 'alert-outline' : 'check-circle-outline') + '<span>' + esc(pesan) + '</span>';
  const w = $('#toast'); w.append(d); while (w.children.length > 3) w.firstChild.remove();
  setTimeout(() => d.remove(), jenis === 'm' ? 5000 : 2600);
}
function bunyi() { try { const c = S.audio || (S.audio = new AudioContext()), o = c.createOscillator(), g = c.createGain(); o.frequency.value = 880; g.gain.value = .08; o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + .09); } catch (e) { } }
function dialog(o) {
  tutupPanel();
  const t = document.createElement('div'), asal = document.activeElement; t.className = 'tirai';
  t.innerHTML = '<div class="dialog ' + (o.lebar ? 'lebar' : '') + '" role="dialog" aria-modal="true" aria-label="' + esc(o.judul) + '"><header><h2>' + esc(o.judul) + '</h2><button class="ikon-btn" data-a="tutup" aria-label="Tutup">' + ik('close') + '</button></header><div class="badan">' + o.isi + '</div>' + (o.kaki ? '<footer>' + o.kaki + '</footer>' : '') + '</div>';
  t._usai = o.usai; t._asal = asal; t.addEventListener('mousedown', e => { if (e.target === t) tutup(t); });
  $('#lapisan').append(t);
  const f = $('[autofocus]', t) || (matchMedia('(min-width:768px)').matches && $('.badan input,.badan select', t)) || $('[data-a=tutup]', t); if (f) f.focus({ preventScroll: true });
  return t;
}
function tutup(t) { t = t || $('#lapisan').lastElementChild; if (!t) return; t.remove(); if (t._usai) t._usai(); if (t._asal && t._asal.isConnected) t._asal.focus({ preventScroll: true }); }
function yakin(judul, pesan, tombol, bahaya) {
  return new Promise(ok => {
    let h = false;
    const d = dialog({ judul, isi: '<p>' + esc(pesan) + '</p>', kaki: '<button class="btn" data-a="tutup">Batal</button><button class="btn ' + (bahaya ? 'b' : 'p') + '" id="yakin-ya">' + esc(tombol) + '</button>', usai: () => ok(h) });
    $('#yakin-ya', d).onclick = () => { h = true; tutup(d); };
  });
}
const baris = (label, isi, kls, bantu) => '<div class="f ' + (kls || '') + '"><label>' + label + '</label>' + isi + (bantu ? '<small>' + bantu + '</small>' : '') + '</div>';
const inp = (n, v, x) => '<input class="inp" name="' + n + '" value="' + esc(v) + '" ' + (x || '') + '>';
const uang = (n, v, x) => inp(n, v ? fAngka(v) : '', 'data-uang inputmode="numeric" autocomplete="off" placeholder="0" ' + (x || ''));
const pilih = (n, o, v, x) => '<select class="inp" name="' + n + '" ' + (x || '') + '>' + o.map(i => { const a = Array.isArray(i) ? i : [i, i]; return '<option value="' + esc(a[0]) + '"' + (String(a[0]) === String(v) ? ' selected' : '') + '>' + esc(a[1]) + '</option>'; }).join('') + '</select>';
/** Dialog formulir: label otomatis tertaut ke isian, galat tampil tepat di bawah kolomnya. */
function formulir(o) {
  const d = dialog({ judul: o.judul, lebar: o.lebar, isi: '<form class="form ' + (o.kls || '') + '" novalidate>' + o.isi + '<button hidden></button></form>', kaki: (o.kiri || '') + '<button class="btn" data-a="tutup">Batal</button><button class="btn p" id="simpan">' + (o.tombol || 'Simpan') + '</button>' });
  rapikanLabel(d);
  const fm = $('form', d);
  const kirim = async () => {
    $$('.err', fm).forEach(e => e.remove()); $$('.salah', fm).forEach(e => e.classList.remove('salah'));
    const v = {}; $$('[name]', fm).forEach(e => v[e.name] = e.type === 'checkbox' ? e.checked : e.dataset.uang !== undefined ? dariUang(e.value) : e.value.trim());
    const salah = o.cek && o.cek(v);
    if (salah) { const e = $('[name="' + salah[0] + '"]', fm), w = e && e.closest('.f'); if (w) { w.classList.add('salah'); w.insertAdjacentHTML('beforeend', '<span class="err" role="alert">' + esc(salah[1]) + '</span>'); e.focus(); } else toast(salah[1], 'm'); return; }
    const b = $('#simpan', d); b.disabled = true;
    try { if (await o.simpan(v, d) !== false) tutup(d); } catch (e) { toast(e.message, 'm'); } finally { b.disabled = false; }
  };
  fm.onsubmit = e => { e.preventDefault(); kirim(); }; $('#simpan', d).onclick = kirim;
  return d;
}
let nId = 0;
function rapikanLabel(r) { $$('.f', r).forEach(f => { const l = $('label', f), i = $('input,select,textarea', f); if (l && i && !l.htmlFor) { i.id = i.id || 'f' + (++nId); l.htmlFor = i.id; } }); }
function tutupPanel() { const p = $('.panel'); if (p) p.remove(); }

/* ==================== KOMPONEN ==================== */
const KATIK = { 'Sembako': ['rice', 'c1'], 'Minuman': ['cup-outline', 'c2'], 'Makanan Ringan': ['cookie-outline', 'c3'], 'Kebutuhan Rumah': ['spray-bottle', 'c4'], 'Bumbu Dapur': ['food-apple-outline', 'c5'] };
const foto = p => { const k = KATIK[p.kategori] || ['package-variant-closed', '']; return '<span class="foto ' + k[1] + '" aria-hidden="true">' + ik(k[0], 'l') + (p.url_foto ? '<img src="' + esc(p.url_foto) + '" alt="" loading="lazy" onerror="this.remove()">' : '') + '</span>'; };
const kosong = (i, t, x) => '<div class="kosong">' + ik(i) + '<p>' + t + '</p>' + (x || '') + '</div>';
const kpi = a => '<div class="kpi">' + a.map(k => '<div class="kartu"><span class="bul ' + (k.w || '') + '">' + ik(k.i) + '</span><div class="isi"><div class="kecil redup">' + k.j + '</div><div class="nl num potong">' + k.n + '</div></div>' + (k.d ? '<div class="dl num">' + k.d + '</div>' : '') + '</div>').join('') + '</div>';
const ubahan = (a, b, t) => { if (!b) return '<span>' + (a ? 'Belum ada pembanding ' : 'Belum ada data ') + t + '</span>'; const p = (a - b) / b * 100, n = p >= 0; return '<span class="' + (n ? 'naik' : 'turun') + ' bar" style="gap:5px">' + ik(n ? 'trending-up' : 'trending-down', 's') + (n ? '+' : '-') + Math.abs(p).toFixed(1).replace('.', ',') + '%</span> ' + t; };
/** Tabel dengan urut kolom, paginasi, dan tampilan kartu di ponsel. kolom: [judul, isi(o), opsi] */
function tabel(id, kolom, data, o) {
  o = o || {}; const st = S.tbl[id] || (S.tbl[id] = { h: 1, u: o.urut === undefined ? -1 : o.urut, a: o.arah || 1 }), per = o.per || 10;
  if (!data.length) return o.kosong || kosong('archive-outline', 'Belum ada data.');
  if (st.u > -1 && kolom[st.u][2] && kolom[st.u][2].s) { const f = kolom[st.u][2].s; data = [...data].sort((x, y) => { const a = f(x), b = f(y); return (a < b ? -1 : a > b ? 1 : 0) * st.a; }); }
  const n = Math.ceil(data.length / per); if (st.h > n) st.h = n;
  const awal = (st.h - 1) * per, lihat = data.slice(awal, awal + per);
  let hl = []; for (let i = Math.max(1, st.h - 1); i <= Math.min(n, st.h + 1); i++) hl.push(i);
  return '<div class="bingkai"><table><thead><tr>' + kolom.map((k, i) => { const c = k[2] || {}; return '<th class="' + (c.n ? 'kanan' : '') + '"' + (st.u === i ? ' aria-sort="' + (st.a > 0 ? 'ascending' : 'descending') + '"' : '') + '>' + (c.s ? '<button data-a="tbl-urut" data-t="' + id + '" data-k="' + i + '">' + k[0] + (st.u === i ? (st.a > 0 ? ' ▲' : ' ▼') : '') + '</button>' : k[0]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
    lihat.map(d => '<tr>' + kolom.map(k => { const c = k[2] || {}; return '<td data-l="' + (c.u ? '' : k[0]) + '" class="' + (c.n ? 'kanan num ' : '') + (c.u ? 'utama-td' : '') + '">' + k[1](d) + '</td>'; }).join('') + '</tr>').join('') + '</tbody></table></div>' +
    (n > 1 ? '<div class="kaki-tbl"><span class="redup num">Menampilkan ' + (awal + 1) + '–' + (awal + lihat.length) + ' dari ' + fAngka(data.length) + '</span><div class="lbr"><button data-a="tbl-hal" data-t="' + id + '" data-h="' + (st.h - 1) + '"' + (st.h < 2 ? ' disabled' : '') + ' aria-label="Halaman sebelumnya">' + ik('chevron-left') + '</button>' + hl.map(h => '<button data-a="tbl-hal" data-t="' + id + '" data-h="' + h + '" class="' + (h === st.h ? 'aktif' : '') + '">' + h + '</button>').join('') + '<button data-a="tbl-hal" data-t="' + id + '" data-h="' + (st.h + 1) + '"' + (st.h >= n ? ' disabled' : '') + ' aria-label="Halaman berikutnya">' + ik('chevron-right') + '</button></div></div>' : '');
}
/* Grafik SVG ringan, tanpa pustaka luar: tampil seketika dan tetap jalan offline. */
const singkat = n => n >= 1e9 ? (n / 1e9).toFixed(1).replace('.', ',') + ' M' : n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' jt' : n >= 1e3 ? Math.round(n / 1e3) + ' rb' : String(Math.round(n));
function garis(titik, tinggi) {
  const id = 'g' + (++nId), kecil = innerWidth < 768, W = kecil ? Math.max(280, innerWidth - 62) : 760, H = kecil ? 200 : tinggi || 230, L = 52, R = 16, A = 12, B = 30, maks0 = Math.max(...titik.map(t => t.y), 1);
  const lk = Math.pow(10, Math.floor(Math.log10(maks0))), lg = [1, 2, 2.5, 5, 10].map(x => x * lk / (maks0 / lk > 4 ? 1 : 2)).find(x => x * 4 >= maks0) || maks0 / 4, maks = lg * 4;
  const X = i => titik.length < 2 ? (W + L) / 2 : L + i * (W - L - R) / (titik.length - 1), Y = v => A + (1 - v / maks) * (H - A - B);
  const jl = titik.map((t, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(t.y).toFixed(1)).join(''), tiap = Math.ceil(titik.length / (kecil ? 4 : 8));
  setTimeout(() => {
    const el = $('#' + id); if (!el) return; const tip = $('.tip', el), tk = $('.tk', el);
    el.onpointermove = e => { const b = el.getBoundingClientRect(), i = Math.max(0, Math.min(titik.length - 1, Math.round(((e.clientX - b.left) / b.width * W - L) / ((W - L - R) / Math.max(1, titik.length - 1))))); tip.hidden = false; tip.innerHTML = esc(titik[i].x) + '<br><b>' + rp(titik[i].y) + '</b>'; tip.style.left = Math.max(60, Math.min(b.width - 60, X(i) / W * b.width)) + 'px'; tip.style.top = Y(titik[i].y) / H * b.height + 'px'; tk.setAttribute('cx', X(i)); tk.setAttribute('cy', Y(titik[i].y)); tk.style.opacity = 1; };
    el.onpointerleave = () => { tip.hidden = true; tk.style.opacity = 0; };
  });
  return '<div class="grafik" id="' + id + '"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Grafik garis: ' + esc(titik.map(t => t.x + ' ' + rp(t.y)).slice(-7).join(', ')) + '"><defs><linearGradient id="' + id + 'w" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#4DB6AC" stop-opacity=".35"/><stop offset="1" stop-color="#4DB6AC" stop-opacity="0"/></linearGradient></defs>' +
    [0, 1, 2, 3, 4].map(i => '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(lg * i) + '" y2="' + Y(lg * i) + '" stroke="var(--garis)"/><text x="' + (L - 8) + '" y="' + (Y(lg * i) + 4) + '" text-anchor="end">' + singkat(lg * i) + '</text>').join('') +
    titik.map((t, i) => i % tiap ? '' : '<text x="' + X(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(t.x) + '</text>').join('') +
    '<path d="' + jl + 'L' + X(titik.length - 1) + ' ' + Y(0) + 'L' + X(0) + ' ' + Y(0) + 'Z" fill="url(#' + id + 'w)"/><path d="' + jl + '" fill="none" stroke="var(--primer-gelap)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/><circle class="tk" r="5" fill="var(--kartu)" stroke="var(--primer-gelap)" stroke-width="2.5" style="opacity:0"/></svg><div class="tip" hidden></div></div>';
}
const hbar = d => { const m = Math.max(...d.map(x => x.y), 1); return '<div class="hbar">' + d.map(x => '<div><div class="bar antara"><span class="potong">' + esc(x.x) + '</span><span class="num" style="white-space:nowrap"><b>' + rp(x.y) + '</b> <span class="redup kecil">(' + esc(x.k) + ')</span></span></div><div class="rel"><i style="width:' + Math.max(1, x.y / m * 100) + '%"></i></div></div>').join('') + '</div>'; };
const WMETODE = { tunai: ['Tunai', 'var(--primer)'], qris: ['QRIS', '#0B6E9E'], kasbon: ['Kasbon', '#F5A623'] };
function donat(d, tengah, sub) {
  const tot = jumlah(d, x => x.y), K = 2 * Math.PI * 70; let geser = 0;
  if (!tot) return kosong('chart-bar', 'Belum ada transaksi pada periode ini.');
  return '<div class="donat"><svg viewBox="0 0 180 180" width="190" role="img" aria-label="' + d.map(x => WMETODE[x.k][0] + ' ' + Math.round(x.y / tot * 100) + '%').join(', ') + '"><g transform="rotate(-90 90 90)" fill="none" stroke-width="22">' + d.map(x => { const p = x.y / tot * K, s = '<circle cx="90" cy="90" r="70" stroke="' + WMETODE[x.k][1] + '" stroke-dasharray="' + Math.max(0, p - (p < K ? 2 : 0)) + ' ' + K + '" stroke-dashoffset="' + -geser + '"/>'; geser += p; return x.y ? s : ''; }).join('') + '</g><text x="90" y="84" text-anchor="middle" font-size="12" fill="var(--teks-2)">' + sub + '</text><text x="90" y="106" text-anchor="middle" font-size="19" font-weight="700" fill="var(--teks)">' + tengah + '</text></svg><div class="legenda num">' + d.map(x => '<span><i style="background:' + WMETODE[x.k][1] + '"></i>' + WMETODE[x.k][0] + ' <b>' + Math.round(x.y / tot * 100) + '%</b></span>').join('') + '</div></div>';
}

/* ==================== MASUK, KELUAR, SHELL, ROUTER ==================== */
const HAL = {};
const MENU = [
  ['dasbor', 'Dasbor', 'view-dashboard-outline', ['admin', 'kasir', 'gudang'], 'Berikut ringkasan warung Anda hari ini.'], ['kasir', 'Kasir', 'cash-register', ['admin', 'kasir'], 'Layani pelanggan dengan cepat.'],
  ['produk', 'Produk', 'archive-outline', ['admin', 'gudang'], 'Kelola daftar barang dan harga.'], ['stok', 'Stok & Gudang', 'warehouse', ['admin', 'gudang'], 'Pantau stok, rak, dan kedaluwarsa.'],
  ['pelanggan', 'Pelanggan', 'account-group-outline', ['admin', 'kasir'], 'Data pelanggan dan riwayat belanja.'], ['piutang', 'Piutang', 'receipt-text-outline', ['admin', 'kasir'], 'Catat dan tagih kasbon.'],
  ['keuangan', 'Keuangan', 'wallet-outline', ['admin', 'kasir'], 'Dompet, shift, dan tutup kasir.'], ['pesanan', 'Pesanan', 'shopping-outline', ['admin', 'kasir'], 'Pesanan COD dari Warung Online.'],
  ['laporan', 'Laporan', 'chart-bar', ['admin', 'gudang'], 'Pantau penjualan, laba, dan arus kas.'], ['retur', 'Retur', 'keyboard-return', ['admin'], 'Kembalikan barang dan uang pelanggan.'],
  ['diskon', 'Diskon', 'tag-outline', ['admin'], 'Atur promo untuk kasir.'], ['pengguna', 'Pengguna', 'account-cog-outline', ['admin'], 'Akun karyawan dan hak akses.'], ['pengaturan', 'Pengaturan', 'cog-outline', ['admin'], 'Identitas toko, struk, dan data.']
];
const PERAN = { admin: 'Pemilik', kasir: 'Kasir', gudang: 'Staf Gudang' };
const MEREK = '<div class="merek"><i>' + ik('storefront-outline', 'l') + '</i><span>QWarung</span></div>';
let pasang = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); pasang = e; const b = $('#b-pasang'); if (b) b.hidden = false; });
addEventListener('appinstalled', () => { pasang = null; const b = $('#b-pasang'); if (b) b.hidden = true; });
const tombolPasang = () => DI_GAS ? '' : '<button type="button" class="btn penuh" id="b-pasang" data-a="pasang"' + (pasang ? '' : ' hidden') + '>' + ik('download') + 'Instal di Perangkat Ini</button>';
/** Halaman pertama PWA: sambungkan perangkat ke warung (akun Google pemilik). */
function tampilSambung(isian, pesan) {
  document.body.classList.add('polos'); S.hal = ''; S.idToko = ''; $('#lapisan').innerHTML = '';
  $('#app-container').innerHTML = '<main class="masuk"><form class="kartu" id="f-sambung" novalidate><div class="tumpuk tengah" style="gap:8px">' + MEREK + '<p class="redup">Kasir digital untuk warung Anda</p></div>' + (pesan ? '<p class="pita" style="padding:12px 16px">' + esc(pesan) + '</p>' : '') + baris('Link Warung', inp('url', isian || '', 'inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="https:/' + '/script.google.com/…/exec"'), '', 'Minta link ini ke pemilik warung.') + '<p class="err merah kecil" role="alert" hidden></p><button class="btn p penuh" style="min-height:50px">Sambungkan</button><hr style="width:100%;border:0;border-top:1px solid var(--garis);margin:0"><button type="button" class="btn penuh" data-a="warung-baru">' + ik('plus') + 'Buat Warung Baru</button>' + tombolPasang() + '<p class="tengah kecil"><a href="privasi.html" target="_self">Kebijakan Privasi</a></p></form></main>';
  rapikanLabel(document);
  $('#f-sambung').onsubmit = async e => {
    e.preventDefault(); const f = e.target, b = $('.btn.p', f), er = $('.err', f), id = ID_WARUNG(f.url.value), salah = t => { er.textContent = t; er.hidden = false; b.disabled = false; b.textContent = 'Sambungkan'; };
    er.hidden = true; if (!id) return salah('Link harus berawalan script.google.com dan berakhiran /exec.');
    b.disabled = true; b.textContent = 'Memeriksa…'; S.idToko = id;
    let t; try { t = await panggil('toko.katalog', {}); } catch (x) { S.idToko = ''; return salah(x.code === 'JARING' ? 'Warung tidak bisa dihubungi. Periksa link, internet, dan pastikan akses deployment "Siapa saja".' : x.message); }
    S.idToko = '';
    if (!await yakin('Sambungkan ke ' + (t.toko.nama || 'warung ini') + '?', 'Lanjutkan hanya bila link ini dari pemilik warung Anda. Username dan kata sandi akan dikirim ke warung tersebut.', 'Sambungkan')) return salah('Belum disambungkan.');
    await IDB.kosong(); LS.s('sesi', null); LS.s('nama_akhir', null); LS.s('kj', null); LS.s('hal', null); S.kj = { items: [], diskon: null, catatan: '' }; LS.s('warung', id); LS.s('nama_warung', t.toko.nama || ''); tampilMasuk();
  };
}
function tampilMasuk(pesan) {
  if (perluSambung()) return tampilSambung('', pesan);
  document.body.classList.add('polos'); S.hal = ''; $('#lapisan').innerHTML = '';
  $('#app-container').innerHTML = '<main class="masuk"><form class="kartu" id="f-masuk" novalidate><div class="tumpuk tengah" style="gap:8px">' + MEREK + '<p class="redup">' + esc(LS.g('nama_warung', '') || 'Kasir digital untuk warung Anda') + '</p></div>' + (pesan ? '<p class="pita" style="padding:12px 16px">' + esc(pesan) + '</p>' : '') +
    baris('Username', inp('username', LS.g('nama_akhir', ''), 'autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="Masukkan username"')) +
    baris('Kata Sandi', '<div class="sandi"><input class="inp" name="sandi" type="password" autocomplete="current-password" placeholder="Masukkan kata sandi"><button type="button" class="ikon-btn" data-a="lihat-sandi" aria-label="Tampilkan kata sandi">' + ik('eye-outline') + '</button></div>') +
    '<p class="err merah kecil" role="alert" hidden></p><button class="btn p penuh" style="min-height:50px">Masuk</button><hr style="width:100%;border:0;border-top:1px solid var(--garis);margin:0"><p class="tengah kecil redup">Lupa kata sandi? Hubungi pemilik warung.</p><button type="button" class="btn penuh" data-a="ke-toko">' + ik('shopping-outline') + 'Belanja di Warung Online</button>' + tombolPasang() + (DI_GAS || API_TETAP ? '' : '<button type="button" class="btn t penuh" data-a="ganti-warung">Ganti warung</button>') + '</form></main>';
  rapikanLabel(document);
  $('#f-masuk').onsubmit = async e => {
    e.preventDefault(); const f = e.target, b = $('.btn.p', f), er = $('.err', f), u = f.username.value.trim().toLowerCase(), s = f.sandi.value;
    er.hidden = true; if (!u || !s) { er.textContent = 'Isi username dan kata sandi.'; er.hidden = false; return; }
    b.disabled = true; b.textContent = 'Memeriksa…';
    try {
      const r = await panggil('masuk', { username: u, sandi: s });
      S.token = r.token; S.user = r.user; LS.s('sesi', { token: r.token, user: r.user }); LS.s('nama_akhir', u);
      await IDB.kosong(); S.db = {}; S.arr = {}; S.ver = {}; S.undo = []; S.siap = r.awal.siap; S.terakhir = Date.now();
      gabung(r.awal.data); putarUlang(); tampilApp(); if (S.antre.length) sinkron();
    } catch (x) { er.textContent = x.message; er.hidden = false; b.disabled = false; b.textContent = 'Masuk'; }
  };
}
function keluar(pesan) { S.user = null; S.token = ''; LS.s('sesi', null); mundur(0); S.db = {}; S.arr = {}; S.ver = {}; S.kotor.clear(); IDB.kosong(); tampilMasuk(pesan); }
function menuBoleh() { return MENU.filter(m => m[3].includes(S.user.peran)); }
function tampilApp() {
  document.body.classList.remove('polos');
  const u = S.user, m = menuBoleh(), bw = (u.peran === 'gudang' ? ['dasbor', 'produk', 'stok', 'laporan'] : u.peran === 'kasir' ? ['kasir', 'dasbor', 'pesanan', 'piutang'] : ['kasir', 'produk', 'stok', 'laporan']);
  $('#app-container').innerHTML = '<div class="app"><nav class="sisi" aria-label="Menu utama">' + MEREK + '<div class="menu">' + m.map(x => '<button data-a="ke" data-h="' + x[0] + '" title="' + x[1] + '">' + ik(x[2]) + '<span>' + x[1] + '</span></button>').join('') + '</div><div class="sisi-bawah"><button data-a="bantuan" title="Butuh bantuan?">' + ik('lifebuoy') + '<span><b>Butuh Bantuan?</b>Panduan singkat</span></button><button data-a="akun" title="Akun saya"><span class="avatar">' + esc(u.nama.charAt(0).toUpperCase()) + '</span><span class="isi potong"><b class="potong">' + esc(u.nama) + '</b>' + PERAN[u.peran] + '</span></button></div></nav>' +
    '<div class="utama"><header class="atas"><div class="salam"><b class="potong"></b><span class="potong"></span></div><div class="cari">' + ik('magnify') + '<input id="cari-g" placeholder="Cari apa saja…" aria-label="Cari menu, produk, transaksi, atau pelanggan" autocomplete="off"><kbd>' + (/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K') + '</kbd></div><button class="bulat" data-a="notif" id="b-notif" aria-label="Notifikasi">' + ik('bell-outline') + '</button>' + (adalah('admin', 'kasir') ? '<button class="bulat kj-btn" data-a="ke" data-h="kasir" id="b-kj" aria-label="Keranjang">' + ik('cart-outline') + '</button>' : '') + '<button class="jaring" id="jaring" data-a="status"></button></header><main id="isi"></main></div>' +
    '<nav class="bawah" aria-label="Menu bawah">' + bw.map(h => { const x = MENU.find(y => y[0] === h); return '<button data-a="ke" data-h="' + h + '">' + ik(x[2]) + '<span>' + (h === 'stok' ? 'Stok' : x[1]) + '</span></button>'; }).join('') + '<button data-a="lainnya">' + ik('menu') + '<span>Lainnya</span></button></nav></div>';
  gambarJaring(); S.kotor.clear();
  const terakhir = LS.g('hal', ''); navigateTo(m.some(x => x[0] === terakhir) ? terakhir : u.peran === 'kasir' ? 'kasir' : 'dasbor', true);
}
/** Satu-satunya cara pindah halaman: tampil/sembunyi di browser, tanpa panggilan server. */
function navigateTo(h, tanpaRiwayat) {
  const m = menuBoleh().find(x => x[0] === h); if (!m) return;
  tutupPanel(); document.body.classList.remove('kj-buka');
  if (S.hal && S.hal !== h && !tanpaRiwayat) S.riwayat.push(S.hal);
  S.hal = h; LS.s('hal', h);
  let el = $('.hal[data-hal="' + h + '"]');
  if (!el) { el = document.createElement('section'); el.className = 'hal'; el.dataset.hal = h; el.innerHTML = HAL[h].rangka(); $('#isi').append(el); rapikanLabel(el); S.kotor.add(h); }
  $$('.hal').forEach(x => x.classList.toggle('aktif', x === el));
  $$('.menu button,.bawah button').forEach(b => { const a = b.dataset.h === h; b.classList.toggle('aktif', a); a ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'); });
  $('.salam b').textContent = matchMedia('(max-width:767px)').matches && h !== 'dasbor' ? m[1] : 'Selamat datang kembali, ' + S.user.nama.split(' ')[0] + '! 👋'; $('.salam span').textContent = m[4];
  if (S.kotor.delete(h)) HAL[h].isi(el);
  gambarLencana(); scrollTo(0, 0);
}
/** Data berubah: halaman aktif digambar sekarang, halaman lain nanti saat dibuka. */
function segarkan() {
  if (!S.user || !S.hal) return;
  Object.keys(HAL).forEach(h => S.kotor.add(h)); S.kotor.delete(S.hal);
  HAL[S.hal].isi($('.hal.aktif')); gambarLencana(); gambarJaring();
}
const gambarHal = () => HAL[S.hal].isi($('.hal.aktif'));
function gambarLencana() {
  const kj = $('#b-kj'), n = notifikasi(), b = $('#b-notif'), po = T('Pesanan_Online').filter(o => o.status === 'baru').length;
  const isi = (el, v, k) => { if (!el) return; let t = $('.titik', el); if (!v) { if (t) t.remove(); return; } if (!t) { t = document.createElement('span'); t.className = 'titik ' + (k || ''); el.append(t); } t.textContent = v > 99 ? '99+' : v; };
  isi(kj, S.kj.items.length, 't'); isi(b, n.length);
  const mp = $('.menu [data-h=pesanan]'); if (mp) { let l = $('.lencana', mp); if (!po) { if (l) l.remove(); } else { if (!l) { l = document.createElement('span'); l.className = 'lencana num'; mp.append(l); } l.textContent = po; } }
  isi($('.bawah [data-h=pesanan]'), po);
}
const batasEd = () => hariIni(Number(atur('hari_kedaluwarsa')) || 30);
const menipis = () => T('Produk').filter(p => p.aktif && p.stok <= p.stok_min);
const hampirEd = () => { const h = hariIni(), b = batasEd(); return T('Produk').filter(p => p.stok > 0 && p.tgl_kedaluwarsa && p.tgl_kedaluwarsa >= h && p.tgl_kedaluwarsa <= b); };
const lewatEd = () => { const h = hariIni(); return T('Produk').filter(p => p.stok > 0 && p.tgl_kedaluwarsa && p.tgl_kedaluwarsa < h); };
function notifikasi() {
  const n = [], h = hariIni();
  if (S.gagal.length) n.push(['alert-outline', 'm', S.gagal.length + ' data ditolak server', 'Ketuk untuk memeriksa', 'gagal', '']);
  const po = T('Pesanan_Online').filter(o => o.status === 'baru'); if (po.length) n.push(['shopping-outline', '', po.length + ' pesanan online baru', po.slice(0, 2).map(o => o.nama).join(', '), 'ke', 'pesanan']);
  const st = adalah('admin', 'gudang');
  const a = lewatEd(), b = menipis(), c = hampirEd(), j = T('Piutang').filter(p => p.sisa > 0 && p.jatuh_tempo && p.jatuh_tempo <= h);
  if (st && a.length) n.push(['alert-outline', 'm', a.length + ' barang sudah kedaluwarsa', a.slice(0, 2).map(p => p.nama).join(', '), 'saring-stok', 'lewat']);
  if (st && b.length) n.push(['archive-outline', 'k', b.length + ' barang stoknya menipis', b.slice(0, 2).map(p => p.nama).join(', '), 'saring-stok', 'menipis']);
  if (st && c.length) n.push(['clock-outline', 'k', c.length + ' barang hampir kedaluwarsa', c.slice(0, 2).map(p => p.nama).join(', '), 'saring-stok', 'hampir']);
  if (j.length) n.push(['receipt-text-outline', 'k', j.length + ' kasbon jatuh tempo', rp(jumlah(j, p => p.sisa)), 'ke', 'piutang']);
  return n;
}
function panel(html) { tutupPanel(); $('.utama').insertAdjacentHTML('beforeend', '<div class="panel">' + html + '</div>'); }

/* ==================== PERHITUNGAN LAPORAN (satu rumus untuk tabel, grafik, ekspor) ==================== */
function itemPerTrx() {
  const a = T('Transaksi_Item'); if (S.idx && S.idx.a === a) return S.idx.m;
  const m = new Map(); a.forEach(i => { const x = m.get(i.id_transaksi); x ? x.push(i) : m.set(i.id_transaksi, [i]); });
  S.idx = { a, m }; return m;
}
const bersihItem = (i, t) => i.subtotal * (t.subtotal ? 1 - t.diskon_transaksi / t.subtotal : 0) * (i.qty ? 1 - i.qty_retur / i.qty : 0);
const labaItem = (i, t) => bersihItem(i, t) - angka_(i.harga_modal_saat_itu) * i.qty + angka_(i.modal_retur);
function rangkum(dari, sampai, kat, kasir) {
  const m = itemPerTrx(), kp = kat ? new Set(T('Produk').filter(p => p.kategori === kat).map(p => p.id)) : null, out = [];
  T('Transaksi').forEach(t => {
    const h = t.tanggal.slice(0, 10); if (h < dari || h > sampai || (kasir && t.kasir !== kasir)) return;
    let it = m.get(t.id) || []; if (kp) { it = it.filter(i => kp.has(i.id_produk)); if (!it.length) return; }
    out.push({ t, h, it, omzet: kp ? jumlah(it, i => bersihItem(i, t)) : t.total - t.total_retur, laba: jumlah(it, i => labaItem(i, t)) });
  });
  return { r: out, omzet: Math.round(jumlah(out, x => x.omzet)), laba: Math.round(jumlah(out, x => x.laba)), n: out.length };
}
const hariAntara = (a, b) => { const o = [], d = new Date(a + 'T12:00'); for (let i = 0; i < 800; i++) { const s = tglStr(d); if (s > b) break; o.push(s); d.setDate(d.getDate() + 1); } return o; };
function tren(r, dari, sampai, mode) {
  const g = new Map(), k = h => { if (mode === 'bulan') return h.slice(0, 7); if (mode === 'minggu') { const d = new Date(h + 'T12:00'); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return tglStr(d); } return h; };
  hariAntara(dari, sampai).forEach(h => g.has(k(h)) || g.set(k(h), 0)); r.forEach(x => g.set(k(x.h), (g.get(k(x.h)) || 0) + x.omzet));
  return [...g].map(([h, y]) => ({ x: mode === 'bulan' ? BLN[+h.slice(5, 7) - 1] + ' ' + h.slice(2, 4) : +h.slice(8, 10) + ' ' + BLN[+h.slice(5, 7) - 1], y }));
}
function terlaris(r, n) {
  const g = {}; r.forEach(x => x.it.forEach(i => { const a = g[i.id_produk] || (g[i.id_produk] = { x: i.nama_produk, y: 0, q: 0 }); a.y += bersihItem(i, x.t); a.q += i.qty - i.qty_retur; }));
  return Object.values(g).filter(a => a.y > 0).sort((a, b) => b.y - a.y).slice(0, n).map(a => ({ ...a, k: fAngka(a.q) }));
}
const porsiMetode = r => ['tunai', 'qris', 'kasbon'].map(k => ({ k, y: r.filter(x => x.t.metode_bayar === k).length }));

/* ==================== DASBOR ==================== */
function kpiHarian() {
  const a = rangkum(hariIni(), hariIni()), b = rangkum(hariIni(-1), hariIni(-1)), pl = new Set(a.r.map(x => x.t.id_pelanggan).filter(Boolean)).size;
  return kpi([{ i: 'cash', j: adalah('kasir') ? 'Penjualan Saya' : 'Total Penjualan', n: rp(a.omzet), d: ubahan(a.omzet, b.omzet, 'dari kemarin') }, { i: 'receipt-text-outline', j: 'Jumlah Transaksi', n: fAngka(a.n), d: ubahan(a.n, b.n, 'dari kemarin') },
  { i: 'account-group-outline', j: 'Pelanggan', n: fAngka(T('Pelanggan').length), d: pl + ' berbelanja hari ini' }, { i: 'basket-outline', j: 'Rata-rata Nilai Transaksi', n: rp(a.n ? a.omzet / a.n : 0), d: ubahan(a.n ? a.omzet / a.n : 0, b.n ? b.omzet / b.n : 0, 'dari kemarin') }]);
}
const kpiStok = () => { const p = T('Produk').filter(x => x.aktif); return kpi([{ i: 'archive-outline', j: 'Produk Aktif', n: fAngka(p.length) }, { i: 'package-variant-closed', j: 'Stok Menipis', n: fAngka(menipis().length), w: 'k' }, { i: 'clock-outline', j: 'Hampir Kedaluwarsa', n: fAngka(hampirEd().length), w: 'k' }, { i: 'alert-outline', j: 'Sudah Kedaluwarsa', n: fAngka(lewatEd().length), w: 'm' }]); };
function catatan() {
  const c = [], a = rangkum(hariIni(-6), hariIni()), l = rangkum(hariIni(-13), hariIni(-7)), top = terlaris(a.r, 1)[0], g = {};
  a.r.forEach(x => { const j = x.t.tanggal.slice(11, 13); g[j] = (g[j] || 0) + 1; }); const j = Object.entries(g).sort((x, y) => y[1] - x[1])[0];
  if (l.omzet && a.omzet) { const p = Math.round((a.omzet - l.omzet) / l.omzet * 100); c.push([p >= 0 ? 'trending-up' : 'trending-down', 'Penjualan 7 hari terakhir ' + (p >= 0 ? 'naik ' : 'turun ') + Math.abs(p) + '% dibanding 7 hari sebelumnya.']); }
  if (top) { const p = T('Produk').find(x => x.nama === top.x); c.push(['lightbulb-outline', top.x + ' paling laku minggu ini (' + top.k + ' terjual)' + (p && p.stok <= p.stok_min ? ', tetapi stoknya tinggal ' + fAngka(p.stok) + '.' : '.')]); }
  if (j && a.n >= 10) c.push(['clock-outline', 'Warung paling ramai sekitar pukul ' + j[0] + '.00.']);
  const h = T('Produk').filter(p => p.aktif && p.stok <= 0).length; if (h) c.push(['package-variant-closed', h + ' produk aktif kehabisan stok dan tidak bisa dijual.']);
  const pt = jumlah(T('Piutang'), p => p.sisa); if (pt) c.push(['receipt-text-outline', 'Kasbon berjalan ' + rp(pt) + ' belum tertagih.']);
  if (!a.n) c.unshift(['lightbulb-outline', 'Belum ada penjualan minggu ini. Mulai transaksi pertama dari menu Kasir.']);
  return '<ul class="catat">' + c.slice(0, 5).map(x => '<li>' + ik(x[0]) + '<span>' + esc(x[1]) + '</span></li>').join('') + '</ul>';
}
const barisStok = p => '<button data-a="stok-ubah" data-id="' + esc(p.id) + '">' + foto(p) + '<span class="isi"><b class="potong tebal" style="display:block">' + esc(p.nama) + '</b><span class="kecil redup">' + esc(p.lokasi_gudang || 'Tanpa rak') + (p.tgl_kedaluwarsa && p.tgl_kedaluwarsa <= batasEd() ? ' • ED ' + fTgl(p.tgl_kedaluwarsa) : '') + '</span></span>' + lencanaStok(p) + '</button>';
const lencanaStok = p => '<span class="lencana num ' + (p.stok <= 0 ? 'm' : p.stok <= p.stok_min ? 'k' : 'h') + '">' + (p.stok <= 0 ? 'Habis' : fAngka(p.stok) + ' ' + esc(p.satuan)) + '</span>';
HAL.dasbor = {
  rangka: () => '<div id="d-isi" class="tumpuk" style="gap:18px"></div>',
  isi(el) {
    const pr = [...new Set([...lewatEd(), ...menipis(), ...hampirEd()])], prio = '<div class="kartu"><h2>Perlu Perhatian</h2>' + (pr.length ? '<div class="lst">' + pr.slice(0, 6).map(adalah('admin', 'gudang') ? barisStok : p => barisStok(p).replace('data-a="stok-ubah"', 'disabled style="opacity:1"')).join('') + '</div>' : kosong('check-circle-outline', 'Semua stok aman.')) + '</div>';
    if (adalah('gudang')) { $('#d-isi', el).innerHTML = kpiStok() + prio; return; }
    const m = rangkum(hariIni(-6), hariIni()), akhir = [...T('Transaksi')].sort((a, b) => a.tanggal < b.tanggal ? 1 : -1).slice(0, 6);
    $('#d-isi', el).innerHTML = kpiHarian() + '<div class="dua"><div class="kartu"><div class="kepala"><div><h2>Tren Penjualan</h2><p class="kecil redup">7 hari terakhir</p></div><b class="num" style="font-size:20px">' + rp(m.omzet) + '</b></div>' + garis(tren(m.r, hariIni(-6), hariIni(), 'hari')) + '</div><div class="kartu"><h2>Catatan Hari Ini</h2>' + catatan() + '</div></div>' +
      '<div class="dua"><div class="kartu"><div class="kepala"><h2>Transaksi Terakhir</h2>' + (adalah('admin') ? '<button class="btn t" data-a="ke" data-h="laporan">Lihat laporan</button>' : '') + '</div>' + (akhir.length ? '<div class="lst">' + akhir.map(t => '<button data-a="trx" data-id="' + esc(t.id) + '"><span class="foto">' + ik({ tunai: 'cash', qris: 'qrcode', kasbon: 'notebook-outline' }[t.metode_bayar]) + '</span><span class="isi"><b class="tebal potong" style="display:block">' + esc(t.nama_pelanggan || 'Pelanggan umum') + '</b><span class="kecil redup">' + lalu(t.tanggal) + ' • ' + esc(t.kasir) + '</span></span><b class="num">' + rp(t.total - t.total_retur) + '</b></button>').join('') + '</div>' : kosong('receipt-text-outline', 'Belum ada transaksi.', '<button class="btn p" data-a="ke" data-h="kasir">Buka Kasir</button>')) + '</div>' + prio + '</div>';
  }
};

/* ==================== KASIR ==================== */
const daftarKategori = () => [...new Set([...(atur('kategori') || '').split(',').map(s => s.trim()).filter(Boolean), ...T('Produk').map(p => p.kategori)])];
const levelBaris = (i, p) => i.level || (S.level === 'auto' ? levelOtomatis_(p, i.qty) : S.level);
/** Keranjang siap hitung: rumusnya hitungTotal_ yang juga dipakai server. */
function hitungKj() {
  const b = S.kj.items.map(i => { const p = ambil('Produk', i.id_produk); if (!p) return null; const lv = levelBaris(i, p); return { ...i, p, level_harga: hargaLevel_(p, lv) === p.harga_eceran && !(p.harga_grosir > 0) ? 'eceran' : lv, harga_satuan: hargaLevel_(p, lv) }; }).filter(Boolean);
  const sub = hitungTotal_(b, 0, 0).subtotal, d = S.kj.diskon; let n = 0;
  if (d) n = d.min_belanja > sub ? 0 : d.jenis === 'persen' ? bulat_(sub * d.nilai / 100) : d.nilai;
  return { b, h: hitungTotal_(b, n, atur('tarif_pajak')) };
}
const simpanKj = () => LS.s('kj', S.kj);
function tambahKj(id, q) {
  const p = ambil('Produk', id); if (!p) return false;
  let i = S.kj.items.find(x => x.id_produk === id); const jadi = qty_((i ? i.qty : 0) + (q || 1));
  if (jadi > p.stok) { toast(p.stok > 0 ? 'Stok ' + p.nama + ' tinggal ' + fAngka(p.stok) + ' ' + p.satuan + '.' : p.nama + ' habis.', 'm'); return false; }
  if (i) i.qty = jadi; else S.kj.items.push(i = { id_produk: id, qty: jadi, diskon_item: 0, catatan: '' });
  simpanKj(); gambarKj(); tandaKartu(id); return true;
}
function setQty(id, q) { const p = ambil('Produk', id), i = S.kj.items.find(x => x.id_produk === id); if (!i) return; if (q > p.stok) { toast('Stok ' + p.nama + ' tinggal ' + fAngka(p.stok) + ' ' + p.satuan + '.', 'm'); q = p.stok; } if (!(q > 0)) S.kj.items = S.kj.items.filter(x => x !== i); else i.qty = qty_(q); simpanKj(); gambarKj(); tandaKartu(id); }
function tandaKartu(id) { const e = $('.hal[data-hal=kasir] .prod[data-id="' + id + '"] .plus'), i = S.kj.items.find(x => x.id_produk === id); if (e) { e.innerHTML = i ? fAngka(i.qty) : ik('plus'); e.classList.toggle('isi-n', !!i); } }
function gambarKj() {
  const { b, h } = hitungKj(), pj = angka_(atur('tarif_pajak')), el = $('#k-item'); if (!el) return;
  el.innerHTML = b.length ? b.map((i, n) => '<div class="brs">' + foto(i.p) + '<button class="nm potong" data-a="kj-rinci" data-id="' + esc(i.id_produk) + '" aria-label="Ubah rincian ' + esc(i.p.nama) + '"><b class="potong">' + esc(i.p.nama) + '</b><span class="kecil redup num">' + rp(i.harga_satuan) + '/' + esc(i.p.satuan) + (i.level_harga === 'grosir' ? ' <span class="teal tebal">Grosir</span>' : '') + (h.baris[n].diskon_item ? ' <span class="merah">-' + rp(h.baris[n].diskon_item) + '</span>' : '') + (i.catatan ? ' • ' + esc(i.catatan) : '') + '</span></button><b class="num">' + rp(h.baris[n].subtotal) + '</b><div class="bw"><div class="step"><button data-a="kj-kurang" data-id="' + esc(i.id_produk) + '" aria-label="Kurangi">' + ik('minus', 's') + '</button><input class="num" value="' + String(i.qty).replace('.', ',') + '" inputmode="decimal" data-qty="' + esc(i.id_produk) + '" aria-label="Jumlah ' + esc(i.p.nama) + '"><button data-a="kj-tambah" data-id="' + esc(i.id_produk) + '" aria-label="Tambah">' + ik('plus', 's') + '</button></div><button class="ikon-btn b" data-a="kj-hapus" data-id="' + esc(i.id_produk) + '" aria-label="Hapus ' + esc(i.p.nama) + '">' + ik('trash-can-outline') + '</button></div></div>').join('') : kosong('basket-outline', 'Keranjang kosong.<br>Ketuk produk atau scan barcode.');
  $('#k-ringkas').innerHTML = '<div class="rk num"><span class="redup">Subtotal</span><span>' + rp(h.subtotal) + '</span></div><div class="rk num"><span class="redup">Diskon' + (S.kj.diskon && S.kj.diskon.nama ? ' (' + esc(S.kj.diskon.nama) + ')' : '') + '</span><span class="teal">-' + rp(h.diskon) + '</span></div>' + (pj ? '<div class="rk num"><span class="redup">Pajak (' + fAngka(pj) + '%)</span><span>' + rp(h.pajak) + '</span></div>' : '') + '<div class="rk total num"><span>Total</span><b>' + rp(h.total) + '</b></div><div class="k-aksi"><button class="btn" data-a="kj-kosong"' + (b.length ? '' : ' disabled') + '>Kosongkan</button><button class="btn p num" data-a="bayar"' + (b.length ? '' : ' disabled') + '>Bayar ' + rp(h.total) + '</button></div>';
  $('#k-catat').innerHTML = ik('note-text-outline', 's') + (S.kj.catatan ? 'Ubah Catatan' : 'Tambah Catatan'); $('#k-diskon').innerHTML = ik('tag-outline', 's') + (S.kj.diskon ? 'Ubah Diskon' : 'Diskon');
  const m = $('#k-melayang'); m.hidden = !b.length; m.innerHTML = ik('cart-outline') + '<span class="isi" style="text-align:left">' + b.length + ' barang</span><span class="num">' + rp(h.total) + '</span>' + ik('chevron-right');
  $$('#k-level button').forEach(x => x.classList.toggle('aktif', x.dataset.v === S.level)); gambarLencana();
}
function saringProduk(q, kat, semua) {
  const k = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  return T('Produk').filter(p => (semua || p.aktif) && (!kat || p.kategori === kat) && (!k.length || (t => k.every(x => t.includes(x)))((p.nama + ' ' + p.barcode + ' ' + p.kategori).toLowerCase())));
}
function gambarGrid() {
  const el = $('#k-grid'); if (!el) return; const d = saringProduk(S.cariK, S.kat), n = {}; S.kj.items.forEach(i => n[i.id_produk] = i.qty);
  el.className = 'grid ' + (S.tampil === 'daftar' ? 'daftar' : '');
  el.innerHTML = d.length ? d.slice(0, S.nGrid).map(p => '<button class="prod" data-a="kj-tambah" data-id="' + esc(p.id) + '"' + (p.stok <= 0 ? ' disabled' : '') + ' aria-label="Tambah ' + esc(p.nama) + ' ' + rp(p.harga_eceran) + '">' + (p.stok <= 0 ? '<span class="lencana a">Habis</span>' : p.stok <= p.stok_min ? '<span class="lencana m num">Stok ' + fAngka(p.stok) + '</span>' : '') + foto(p) + '<span class="nm">' + esc(p.nama) + '</span><span class="hg num">' + rp(p.harga_eceran) + '<span class="plus num ' + (n[p.id] ? 'isi-n' : '') + '">' + (n[p.id] ? fAngka(n[p.id]) : ik('plus')) + '</span></span></button>').join('') : '<div style="grid-column:1/-1">' + kosong('magnify', S.cariK ? 'Tidak ada produk "' + esc(S.cariK) + '".' : 'Belum ada produk.', adalah('admin') ? '<button class="btn p" data-a="produk-baru">Tambah Produk</button>' : '') + '</div>';
  $('#k-lagi').hidden = d.length <= S.nGrid;
}
HAL.kasir = {
  rangka: () => '<div id="k-kpi"></div><div id="k-shift"></div><div class="pos"><div class="kj-tirai" data-a="kj-tutup"></div><section class="kartu struk-kini" aria-label="Penjualan saat ini"><div class="kepala"><h2 class="potong">Penjualan Saat Ini</h2><div class="seg" id="k-level" role="group" aria-label="Level harga">' + [['auto', 'Auto'], ['eceran', 'Eceran'], ['grosir', 'Grosir']].map(x => '<button data-a="level" data-v="' + x[0] + '">' + x[1] + '</button>').join('') + '</div></div><div class="k-item" id="k-item"></div><div class="k-bar"><button class="btn k" id="k-catat" data-a="kj-catat"></button><button class="btn k" id="k-diskon" data-a="kj-diskon"></button></div><div class="k-ringkas" id="k-ringkas"></div></section>' +
    '<section class="kartu tumpuk" aria-label="Katalog produk"><div class="scan"><div class="cari">' + ik('magnify') + '<input id="k-cari" data-i="k-cari" placeholder="Cari produk atau scan barcode…" aria-label="Cari produk atau barcode" autocomplete="off" enterkeyhint="search"></div><button class="ikon-btn" data-a="kamera" aria-label="Scan barcode dengan kamera">' + ik('barcode-scan') + '</button><button class="ikon-btn" data-a="suara" aria-label="Tambah dengan suara">' + ik('microphone-outline') + '</button></div><div class="bar"><div class="chip-baris isi" id="k-chip"></div><button class="bulat" data-a="tampil" aria-label="Ganti tampilan"></button></div><div id="k-grid"></div><button class="btn penuh" id="k-lagi" data-a="grid-lagi" hidden>Tampilkan lebih banyak</button></section></div><button class="melayang" id="k-melayang" data-a="kj-buka" hidden></button>',
  isi(el) {
    $('#k-kpi').innerHTML = kpiHarian();
    $('#k-shift').innerHTML = shiftSaya() ? '' : '<div class="pita">' + ik('clock-outline') + '<span class="isi">Shift belum dibuka. Buka shift agar uang di laci bisa dicocokkan.</span><button class="btn k" data-a="shift-buka">Buka Shift</button></div>';
    $('#k-chip').innerHTML = [''].concat(daftarKategori().filter(k => T('Produk').some(p => p.aktif && p.kategori === k))).map(k => '<button class="chip ' + (k === S.kat ? 'aktif' : '') + '" data-a="kat" data-k="' + esc(k) + '">' + (esc(k) || 'Semua') + '</button>').join('');
    $('[data-a=tampil]', el).innerHTML = ik(S.tampil === 'grid' ? 'view-list-outline' : 'view-grid-outline'); gambarGrid(); if (!$('#k-item input:focus')) gambarKj();
  }
};
const shiftSaya = () => T('Shift').find(s => s.kasir === S.user.username && s.status === 'buka');
function pilihPelanggan(v) { return pilih('id_pelanggan', [['', 'Pilih pelanggan…'], ...[...T('Pelanggan')].sort((a, b) => a.nama.localeCompare(b.nama)).map(c => [c.id, c.nama + (c.total_piutang ? ' (kasbon ' + rp(c.total_piutang) + ')' : '')])], v); }
function bukaBayar() {
  const { b, h } = hitungKj(); if (!b.length) return; document.body.classList.remove('kj-buka');
  let metode = 'tunai', terima = 0; const cepat = [...new Set([h.total, ...[5e3, 1e4, 2e4, 5e4, 1e5].map(x => Math.ceil(h.total / x) * x)])].sort((x, y) => x - y).slice(0, 5);
  const d = dialog({ judul: 'Pembayaran', isi: '<div class="tumpuk"><div class="tagihan"><span class="redup">Total Tagihan • ' + b.length + ' barang</span><b class="num">' + rp(h.total) + '</b></div><div class="metode" role="group" aria-label="Metode bayar">' + [['tunai', 'Tunai', 'cash'], ['qris', 'QRIS', 'qrcode'], ['kasbon', 'Kasbon', 'notebook-outline']].map(m => '<button data-m="' + m[0] + '">' + ik(m[2], 'l') + m[1] + '</button>').join('') + '</div><div id="b-isi" class="tumpuk"></div></div>', kaki: '<button class="btn p penuh" id="b-ok" style="min-height:52px;font-size:16px">Selesaikan Pembayaran</button>' });
  const cek = () => { const k = terima - h.total, e = $('#b-kembali', d); if (e) { e.className = 'kembali num' + (k < 0 ? ' m' : ''); e.innerHTML = '<span>' + (k < 0 ? 'Kurang' : 'Kembalian') + '</span><b>' + rp(Math.abs(k)) + '</b>'; } $('#b-ok', d).disabled = metode === 'tunai' ? k < 0 : metode === 'kasbon' && !($('[name=id_pelanggan]', d) || {}).value; };
  const gambar = () => {
    $$('[data-m]', d).forEach(x => { x.classList.toggle('aktif', x.dataset.m === metode); x.setAttribute('aria-pressed', x.dataset.m === metode); });
    $('#b-isi', d).innerHTML = metode === 'tunai' ? '<div class="f"><label>Nominal Diterima (Rp)</label><input class="inp num terima" data-uang inputmode="numeric" autocomplete="off" placeholder="0"></div><div class="bar wrap" style="gap:8px">' + cepat.map((c, i) => '<button class="chip num" data-c="' + c + '">' + (i ? fAngka(c) : 'Uang Pas') + '</button>').join('') + '</div><div id="b-kembali"></div>'
      : metode === 'qris' ? '<div class="tengah tumpuk">' + (atur('qris_url') ? '<img src="' + esc(atur('qris_url')) + '" alt="Kode QRIS toko" style="max-width:260px;width:100%;margin:auto;border-radius:12px;background:#fff">' : '<p class="pita" style="padding:12px 16px">Gambar QRIS belum diatur di Pengaturan.</p>') + '<p class="redup">Pastikan pembayaran sudah masuk di aplikasi QRIS Anda sebelum menyelesaikan.</p></div>'
        : baris('Pelanggan', '<div class="bar">' + pilihPelanggan(S.kj.id_pelanggan) + '<button class="btn k" data-a="plg-baru" data-bayar="1">' + ik('plus') + 'Baru</button></div>') + baris('Jatuh Tempo', inp('tempo', hariIni(14), 'type="date" min="' + hariIni() + '"'));
    rapikanLabel(d); const t = $('.terima', d); if (t) { t.oninput = () => { terima = dariUang(t.value); cek(); }; if (matchMedia('(min-width:768px)').matches) t.focus(); }
    $$('[data-c]', d).forEach(x => x.onclick = () => { terima = Number(x.dataset.c); $('.terima', d).value = fAngka(terima); cek(); });
    const s = $('[name=id_pelanggan]', d); if (s) s.onchange = () => { S.kj.id_pelanggan = s.value; cek(); }; cek();
  };
  $$('[data-m]', d).forEach(x => x.onclick = () => { metode = x.dataset.m; terima = 0; gambar(); }); d._gambar = gambar; gambar();
  d.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.classList.contains('terima') && !$('#b-ok', d).disabled) $('#b-ok', d).click(); });
  $('#b-ok', d).onclick = () => {
    const id = idBaru('TRX'), plg = metode === 'kasbon' ? $('[name=id_pelanggan]', d).value : '';
    // Hitung ulang: harga bisa saja diperbarui server saat dialog terbuka.
    const k = hitungKj(); if (k.h.total !== h.total) { tutup(d); toast('Harga baru saja berubah, periksa total lagi.', 'm'); gambarKj(); return; }
    const ok = jalankan('transaksi.buat', { id, items: k.b.map(i => ({ id_produk: i.id_produk, nama_produk: i.p.nama, qty: i.qty, level_harga: i.level_harga, harga_satuan: i.harga_satuan, diskon_item: i.diskon_item, catatan: i.catatan })), diskon_transaksi: h.diskon, metode_bayar: metode, dibayar: metode === 'tunai' ? terima : 0, id_pelanggan: plg, jatuh_tempo: metode === 'kasbon' ? $('[name=tempo]', d).value : '', catatan: S.kj.catatan });
    if (!ok) return;
    S.kj = { items: [], diskon: null, catatan: '' }; S.level = 'auto'; simpanKj(); tutup(d); gambarKj(); gambarGrid(); bunyi(); tampilSukses(id);
  };
}

/* ==================== STRUK: satu susunan untuk pratinjau, ESC/POS, cetak browser, WhatsApp ==================== */
function barisStruk(t, lebar) {
  const W = lebar === '80' ? 48 : 32, o = [], potong = (s, w) => { const r = []; let b = ''; String(s).split(/\s+/).forEach(k => { while (k.length > w) { if (b) { r.push(b); b = ''; } r.push(k.slice(0, w)); k = k.slice(w); } if ((b + ' ' + k).trim().length > w) { r.push(b); b = k; } else b = (b + ' ' + k).trim(); }); if (b) r.push(b); return r; };
  const c = (s, x) => potong(s, x && x.besar ? W / 2 : W).forEach(l => o.push({ t: l, c: 1, ...x })), lr = (a, b, x) => { a = String(a); b = String(b); if (a.length + b.length + 1 > W) { potong(a, W).forEach(l => o.push({ t: l })); a = ''; } o.push({ t: a + ' '.repeat(Math.max(1, W - a.length - b.length)) + b, ...x }); }, g = () => o.push({ t: '-'.repeat(W) });
  c(atur('nama_toko') || 'QWarung', { b: 1, besar: 1 }); if (atur('alamat')) c(atur('alamat')); if (atur('telepon')) c('Telp: ' + atur('telepon')); if (atur('header_struk')) c(atur('header_struk'));
  g(); lr('Tanggal', t.tanggal.slice(8, 10) + '/' + t.tanggal.slice(5, 7) + '/' + t.tanggal.slice(0, 4) + ' ' + t.tanggal.slice(11, 16)); lr('No', t.id.replace('TRX-', '')); lr('Kasir', t.kasir); if (t.nama_pelanggan) lr('Pelanggan', t.nama_pelanggan); g();
  (itemPerTrx().get(t.id) || []).forEach(i => { potong(i.nama_produk, W).forEach(l => o.push({ t: l })); lr('  ' + fAngka(i.qty) + ' x ' + fAngka(i.harga_satuan), fAngka(i.qty * i.harga_satuan)); if (i.diskon_item) lr('  Diskon', '-' + fAngka(i.diskon_item)); if (i.catatan) o.push({ t: '  * ' + i.catatan.slice(0, W - 4) }); });
  g(); lr('Subtotal', fAngka(t.subtotal)); if (t.diskon_transaksi) lr('Diskon', '-' + fAngka(t.diskon_transaksi)); if (t.pajak) lr('Pajak', fAngka(t.pajak)); lr('TOTAL', rp(t.total), { b: 1 });
  if (t.metode_bayar === 'tunai') { lr('Tunai', fAngka(t.dibayar)); lr('Kembalian', fAngka(t.kembalian)); } else if (t.metode_bayar === 'qris') lr('QRIS', fAngka(t.total)); else { const p = ambil('Piutang', 'PT-' + t.id); lr('KASBON', t.status === 'lunas' ? 'LUNAS' : 'BELUM LUNAS', { b: 1 }); if (p && p.jatuh_tempo) lr('Jatuh tempo', fTgl(p.jatuh_tempo)); }
  if (t.total_retur) lr('Diretur', '-' + fAngka(t.total_retur)); if (t.catatan) { g(); c(t.catatan); } g(); String(atur('footer_struk') || 'Terima kasih!').split('\n').forEach(s => c(s));
  return { W, o };
}
const htmlStruk = (t, l) => { const { W, o } = barisStruk(t, l); return '<div class="kertas" style="font-size:' + (W > 32 ? 11 : 12) + 'px">' + o.map(x => { const w = x.besar ? W / 2 : W, s = esc(x.c ? ' '.repeat(Math.max(0, Math.floor((w - x.t.length) / 2))) + x.t : x.t) || ' '; return x.besar ? '<b style="font-size:2em;line-height:1.2">' + s + '</b>' : x.b ? '<b>' + s + '</b>' : s; }).join('\n') + '</div>'; };
function escpos(t, l) {
  const { W, o } = barisStruk(t, l), b = [27, 64], tulis = s => { for (const c of s.normalize('NFKD')) { const k = c.charCodeAt(0); if (k > 31 && k < 127) b.push(k); } };
  o.forEach(x => { b.push(27, 97, x.c ? 1 : 0, 27, 69, x.b ? 1 : 0, 29, 33, x.besar ? 17 : 0); tulis(x.t); b.push(10); }); b.push(29, 33, 0, 27, 69, 0, 10, 10, 10); if (W > 32) b.push(29, 86, 66, 0); return new Uint8Array(b);
}
async function cetakBluetooth(data) {
  if (!navigator.bluetooth) throw new Error('Browser ini tidak mendukung Bluetooth langsung. Pilih RawBT atau dialog cetak.');
  if (!S.bt || !S.bt.service.device.gatt.connected) {
    const LY = ['000018f0-0000-1000-8000-00805f9b34fb', '0000ff00-0000-1000-8000-00805f9b34fb', '0000ffe0-0000-1000-8000-00805f9b34fb', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', '49535343-fe7d-4ae5-8fa9-9fafd205e455'];
    const dv = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: LY }), sv = await (await dv.gatt.connect()).getPrimaryServices(); S.bt = null;
    for (const s of sv) for (const c of await s.getCharacteristics()) if (!S.bt && (c.properties.write || c.properties.writeWithoutResponse)) S.bt = c;
    if (!S.bt) throw new Error('Perangkat itu bukan printer struk yang dikenali.');
  }
  for (let i = 0; i < data.length; i += 100) { const p = data.slice(i, i + 100); S.bt.properties.writeWithoutResponse ? await S.bt.writeValueWithoutResponse(p) : await S.bt.writeValue(p); await new Promise(r => setTimeout(r, 25)); }
}
function cetakPeramban(html, mm) { const c = $('#cetak'); c.innerHTML = html; c.style.display = 'block'; const tg = Math.ceil(c.scrollHeight * 25.4 / 96) + 12; c.style.display = ''; let s = $('#gaya-cetak'); if (!s) { s = document.createElement('style'); s.id = 'gaya-cetak'; document.head.append(s); } s.textContent = '@page{size:' + mm + 'mm ' + tg + 'mm;margin:2mm 0}@media print{#cetak .kertas{font-size:' + (mm === '80' ? '7.6pt' : '7.4pt') + '!important}}'; setTimeout(() => print(), 60); }
async function cetakStruk(id) {
  const t = ambil('Transaksi', id), l = S.kertas || atur('ukuran_printer') || '58'; if (!t) return;
  if (S.printer === 'peramban') return cetakPeramban(htmlStruk(t, l), l);
  const d = escpos(t, l);
  if (S.printer === 'rawbt') { const a = document.createElement('a'); a.href = 'rawbt:base64,' + btoa(String.fromCharCode(...d)); a.target = '_top'; a.click(); return; }
  try { toast('Mengirim ke printer…'); await cetakBluetooth(d); toast('Struk tercetak'); } catch (e) { if (e.name === 'NotFoundError') return; S.bt = null; toast(e.message + ' Membuka dialog cetak.', 'm'); cetakPeramban(htmlStruk(t, l), l); }
}
function bukaTaut(u) { const a = document.createElement('a'); a.href = u; a.target = '_blank'; a.rel = 'noopener'; document.body.append(a); a.click(); a.remove(); }
const waUrl = (n, p) => 'https://wa.me/' + (n ? '62' + normalWa_(n).slice(1) : '') + '?text=' + encodeURIComponent(p);
const teksStruk = t => { const { W, o } = barisStruk(t, '58'); return '```' + o.map(x => x.c ? ' '.repeat(Math.max(0, Math.floor((W - x.t.length) / 2))) + x.t : x.t).join('\n') + '```'; };
function bagianStruk(t) {
  const l = S.kertas || atur('ukuran_printer') || '58';
  return '<div class="tumpuk"><div class="kepala"><h3>Struk</h3><div class="seg" role="group" aria-label="Lebar kertas">' + ['58', '80'].map(x => '<button data-a="kertas" data-v="' + x + '" data-id="' + esc(t.id) + '" class="' + (x === l ? 'aktif' : '') + '">' + x + 'mm</button>').join('') + '</div></div><div id="pra-struk">' + htmlStruk(t, l) + '</div>' + baris('Cara cetak', pilih('printer', [['peramban', 'Dialog cetak (USB/AirPrint)'], ['bluetooth', 'Bluetooth langsung (Chrome)'], ['rawbt', 'Aplikasi RawBT (Android)']], S.printer, 'data-i="printer"')) + '</div>';
}
function tampilSukses(id) {
  const t = ambil('Transaksi', id);
  dialog({ judul: 'Transaksi Selesai', lebar: 1, isi: '<div class="sukses"><div class="berhasil"><div class="cek">' + ik('check') + '</div><h2>' + (t.metode_bayar === 'kasbon' ? 'Kasbon Tercatat' : 'Pembayaran Berhasil') + '</h2><div class="besar num">' + rp(t.total) + '</div>' + (t.metode_bayar === 'tunai' ? '<p class="num tebal">Kembalian ' + rp(t.kembalian) + '</p>' : '') + '<button class="btn" data-a="cetak" data-id="' + esc(id) + '">' + ik('printer-outline') + 'Cetak Struk</button><button class="btn" data-a="wa-struk" data-id="' + esc(id) + '">' + ik('whatsapp') + 'Kirim via WhatsApp</button><button class="btn g" data-a="tutup" autofocus>' + ik('cart-outline') + 'Transaksi Baru</button></div>' + bagianStruk(t) + '</div>' });
}
const lencanaTrx = t => t.total_retur >= t.total && t.total ? '<span class="lencana a">Diretur</span>' : t.status === 'lunas' ? '<span class="lencana h">Lunas</span>' : '<span class="lencana k">Belum lunas</span>';
function rinciTrx(id) {
  const t = ambil('Transaksi', id); if (!t) return toast('Rincian transaksi tidak ada di perangkat ini.', 'm');
  dialog({ judul: 'Transaksi ' + id.replace('TRX-', ''), isi: '<div class="tumpuk"><div class="bar wrap antara"><span>' + fJam(t.tanggal) + ' • ' + esc(t.kasir) + '</span>' + lencanaTrx(t) + '</div>' + bagianStruk(t) + '</div>', kaki: (adalah('admin') && t.total_retur < t.total ? '<button class="btn" data-a="retur-dari" data-id="' + esc(id) + '">Retur</button>' : '') + '<button class="btn" data-a="wa-struk" data-id="' + esc(id) + '">' + ik('whatsapp') + 'WhatsApp</button><button class="btn p" data-a="cetak" data-id="' + esc(id) + '">' + ik('printer-outline') + 'Cetak</button>' });
}

/* ==================== PRODUK ==================== */
function saringP(k) { return S.saring[k] || (S.saring[k] = { q: '', kat: '', st: '', rak: '' }); }
function terapkanSaring(f, semua) {
  const h = hariIni(), b = batasEd();
  return saringProduk(f.q, f.kat, semua).filter(p => (!f.rak || p.lokasi_gudang === f.rak) && (!f.st || (f.st === 'aman' ? p.stok > p.stok_min : f.st === 'menipis' ? p.stok <= p.stok_min : f.st === 'habis' ? p.stok <= 0 : f.st === 'hampir' ? p.stok > 0 && p.tgl_kedaluwarsa && p.tgl_kedaluwarsa >= h && p.tgl_kedaluwarsa <= b : f.st === 'lewat' ? p.stok > 0 && p.tgl_kedaluwarsa && p.tgl_kedaluwarsa < h : !p.aktif)));
}
const barSaring = h => '<div class="kartu saring" data-saring="' + h + '"><div class="cari">' + ik('magnify') + '<input data-i="saring" data-k="q" placeholder="Cari nama atau barcode…" aria-label="Cari nama atau barcode"></div><div class="sr-kat"></div><select class="inp" data-i="saring" data-k="st" aria-label="Status stok">' + [['', 'Status Stok: Semua'], ['aman', 'Aman'], ['menipis', 'Menipis'], ['habis', 'Habis'], ['hampir', 'Hampir kedaluwarsa'], ['lewat', 'Sudah kedaluwarsa'], ['nonaktif', 'Nonaktif']].map(o => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select><div class="sr-rak"></div></div>';
function isiSaring(el, h) {
  const f = saringP(h), r = [...new Set(T('Produk').map(p => p.lokasi_gudang).filter(Boolean))].sort();
  $('.sr-kat', el).innerHTML = pilih('kat', [['', 'Semua Kategori'], ...daftarKategori()], f.kat, 'data-i="saring" data-k="kat" aria-label="Kategori"'); $('.sr-rak', el).innerHTML = pilih('rak', [['', 'Semua Rak / Gudang'], ...r], f.rak, 'data-i="saring" data-k="rak" aria-label="Rak"');
  $('[data-k=st]', el).value = f.st; const q = $('[data-k=q]', el); if (document.activeElement !== q) q.value = f.q;
}
const edTeks = p => !p.tgl_kedaluwarsa ? '-' : '<span class="' + (p.tgl_kedaluwarsa < hariIni() ? 'merah tebal' : p.tgl_kedaluwarsa <= batasEd() ? 'kuning tebal' : '') + '">' + fTgl(p.tgl_kedaluwarsa) + '</span>';
const namaP = p => '<div class="bar">' + foto(p) + '<div class="isi"><b class="tebal">' + esc(p.nama) + '</b><div class="kecil redup num">' + (esc(p.barcode) || 'Tanpa barcode') + '</div></div></div>';
HAL.produk = {
  rangka: () => '<div class="kepala"><div><h1>Produk</h1><p class="redup" id="p-jml"></p></div>' + (adalah('admin') ? '<div class="bar wrap"><button class="btn" data-a="impor">' + ik('upload') + 'Impor Excel</button><button class="btn" data-a="ekspor-produk">' + ik('download') + 'Ekspor Excel</button><button class="btn p" data-a="produk-baru">' + ik('plus') + 'Tambah Produk</button></div>' : '') + '</div>' + barSaring('produk') + '<div class="kartu" id="p-tabel"></div>',
  isi(el) {
    isiSaring(el, 'produk'); const d = terapkanSaring(saringP('produk'), true), a = adalah('admin');
    $('#p-jml').textContent = fAngka(T('Produk').length) + ' produk terdaftar';
    $('#p-tabel').innerHTML = tabel('produk', [['Produk', namaP, { s: p => p.nama.toLowerCase(), u: 1 }], ['Kategori', p => '<span class="lencana">' + esc(p.kategori) + '</span>', { s: p => p.kategori }], ...(a ? [['Modal', p => rp(p.harga_modal), { n: 1, s: p => p.harga_modal }]] : []), ['Eceran', p => '<b>' + rp(p.harga_eceran) + '</b>', { n: 1, s: p => p.harga_eceran }], ['Grosir', p => p.harga_grosir ? '<span class="teal">' + rp(p.harga_grosir) + '</span> <span class="kecil redup">≥' + fAngka(p.min_qty_grosir) + '</span>' : '-', { n: 1, s: p => p.harga_grosir }], ['Stok', lencanaStok, { s: p => p.stok }],
      ...(a ? [['Aktif', p => '<button class="sakelar" role="switch" aria-checked="' + p.aktif + '" data-a="produk-aktif" data-id="' + esc(p.id) + '" aria-label="' + esc(p.nama) + ' aktif"></button>'], ['', p => '<div class="aksi"><button class="ikon-btn" data-a="produk-ubah" data-id="' + esc(p.id) + '" aria-label="Ubah ' + esc(p.nama) + '">' + ik('pencil-outline') + '</button><button class="ikon-btn b" data-a="produk-hapus" data-id="' + esc(p.id) + '" aria-label="Hapus ' + esc(p.nama) + '">' + ik('trash-can-outline') + '</button></div>']] : [])], d, { urut: 0, kosong: kosong('archive-outline', 'Tidak ada produk yang cocok.', a ? '<button class="btn p" data-a="produk-baru">Tambah Produk</button>' : '') });
  }
};
function formProduk(p, awal) {
  const b = !p, v = p || { satuan: 'pcs', ...awal }, id = p ? p.id : idBaru('P'); let url = v.url_foto || '';
  const d = formulir({
    judul: b ? 'Tambah Produk' : 'Ubah Produk', lebar: 1, kls: 't', tombol: 'Simpan Produk',
    isi: '<div class="l bar wrap"><span id="fp-foto">' + foto({ ...v }) + '</span><button type="button" class="btn k" id="fp-unggah">' + ik('camera-outline') + 'Unggah Foto</button><button type="button" class="btn k" id="fp-ai">' + ik('creation') + 'Buat dengan AI</button><input type="file" id="fp-file" accept="image/*" hidden></div>' +
      baris('Nama Produk', inp('nama', v.nama, 'maxlength="100"'), 'l') + baris('Barcode', '<div class="bar" style="gap:4px">' + inp('barcode', v.barcode, 'autocomplete="off"') + '<button type="button" class="ikon-btn" id="fp-scan" aria-label="Scan barcode">' + ik('barcode-scan') + '</button></div>') + baris('Kategori', inp('kategori', v.kategori, 'list="dl-kat" autocomplete="off"') + '<datalist id="dl-kat">' + daftarKategori().map(k => '<option value="' + esc(k) + '">').join('') + '</datalist>') +
      baris('Harga Modal (Rp)', uang('harga_modal', v.harga_modal)) + baris('Harga Eceran (Rp)', uang('harga_eceran', v.harga_eceran)) + baris('Harga Grosir (Rp)', uang('harga_grosir', v.harga_grosir)) + baris('Min. Qty Grosir', inp('min_qty_grosir', v.min_qty_grosir || '', 'inputmode="decimal" placeholder="0"')) +
      baris('Satuan', inp('satuan', v.satuan, 'list="dl-sat"') + '<datalist id="dl-sat">' + ['pcs', 'kg', 'liter', 'bks', 'botol', 'kotak', 'sak', 'dus'].map(k => '<option value="' + k + '">').join('') + '</datalist>') + (b ? baris('Stok Awal', inp('stok', '', 'inputmode="decimal" placeholder="0"')) : '') + baris('Stok Minimum', inp('stok_min', v.stok_min || '', 'inputmode="decimal" placeholder="0"')) + baris('Rak / Gudang', inp('lokasi_gudang', v.lokasi_gudang)) + baris('Kedaluwarsa', inp('tgl_kedaluwarsa', v.tgl_kedaluwarsa, 'type="date"')) + '<p class="l pita" id="fp-awas" style="padding:12px 16px" hidden></p>',
    cek: x => !x.nama ? ['nama', 'Nama produk wajib diisi.'] : !x.harga_eceran ? ['harga_eceran', 'Harga eceran wajib diisi.'] : x.barcode && T('Produk').some(q => q.barcode === x.barcode && q.id !== id) ? ['barcode', 'Barcode sudah dipakai produk lain.'] : null,
    simpan: x => { ['min_qty_grosir', 'stok_min', 'stok'].forEach(k => x[k] = dariQty(x[k])); if (jalankan('produk.simpan', { ...x, id, url_foto: url }) === false) return false; toast('Produk disimpan'); }
  });
  const awas = () => { const m = dariUang($('[name=harga_modal]', d).value), a = ['harga_eceran', 'harga_grosir'].filter(k => { const h = dariUang($('[name=' + k + ']', d).value); return h && h < m; }), e = $('#fp-awas', d); e.hidden = !a.length; e.textContent = 'Harga ' + a.map(k => k.slice(6)).join(' dan ') + ' di bawah harga modal. Anda akan rugi.'; };
  d.addEventListener('input', awas); awas();
  const pasang = u => { url = u; $('#fp-foto', d).innerHTML = foto({ kategori: $('[name=kategori]', d).value, url_foto: u }); };
  const sibuk = async (btn, f) => { const h = btn.innerHTML; btn.disabled = true; btn.textContent = 'Memproses…'; try { pasang((await f()).url); toast('Foto siap. Ketuk Simpan Produk.'); } catch (e) { toast(e.message, 'm'); } btn.disabled = false; btn.innerHTML = h; };
  $('#fp-unggah', d).onclick = () => $('#fp-file', d).click(); $('#fp-scan', d).onclick = () => scanKamera(k => { $('[name=barcode]', d).value = k; });
  $('#fp-file', d).onchange = e => { const f = e.target.files[0]; if (f) sibuk($('#fp-unggah', d), async () => panggil('foto.unggah', { data: await kecilkan(f, 600), nama: id + '.jpg' })); };
  $('#fp-ai', d).onclick = e => { if (!S.siap.ai) return toast('Foto AI belum aktif. Pasang kunci Gemini di Script Properties (lihat panduan).', 'm'); const n = $('[name=nama]', d).value.trim(); if (!n) return toast('Isi nama produk dulu.', 'm'); sibuk(e.currentTarget, () => panggil('foto.ai', { nama: n, kategori: $('[name=kategori]', d).value }, 120000)); };
}
function kecilkan(f, maks) { return new Promise((ok, no) => { const i = new Image(), u = URL.createObjectURL(f); i.onload = () => { const s = Math.min(1, maks / Math.max(i.width, i.height)), c = document.createElement('canvas'); c.width = i.width * s; c.height = i.height * s; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(i, 0, 0, c.width, c.height); URL.revokeObjectURL(u); ok(c.toDataURL('image/jpeg', .82)); }; i.onerror = () => no(new Error('Gambar tidak bisa dibaca.')); i.src = u; }); }

/* ==================== STOK ==================== */
HAL.stok = {
  rangka: () => '<div class="kepala"><div><h1>Stok & Gudang</h1><p class="redup">Setiap perubahan stok tercatat beserta alasannya.</p></div><button class="btn p" data-a="stok-ubah">' + ik('plus') + 'Catat Stok</button></div><div id="s-kpi"></div>' + barSaring('stok') + '<div class="kartu" id="s-tabel"></div><div class="kartu"><h2>Riwayat Perubahan Stok</h2><div id="s-log" style="margin-top:14px"></div></div>',
  isi(el) {
    const kr = (i, w, j, n, k, t) => '<button class="kartu bar" data-a="saring-stok" data-v="' + k + '" style="text-align:left"><span class="foto ' + w + '" style="border-radius:50%;width:52px;height:52px">' + ik(i, 'l') + '</span><span class="isi"><b style="font-size:16px">' + j + ' (<span class="num">' + n + '</span>)</b><br><span class="kecil redup">' + t + '</span></span><span class="teal kecil tebal">Lihat</span></button>';
    $('#s-kpi').innerHTML = '<div class="saring" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">' + kr('archive-outline', 'c1', 'Stok Menipis', menipis().length, 'menipis', 'Perlu segera restok') + kr('clock-outline', 'c1', 'Hampir Kedaluwarsa', hampirEd().length, 'hampir', 'Dalam ' + (atur('hari_kedaluwarsa') || 30) + ' hari') + kr('alert-outline', 'c3', 'Sudah Kedaluwarsa', lewatEd().length, 'lewat', 'Segera tarik dari rak') + '</div>';
    isiSaring(el, 'stok');
    $('#s-tabel').innerHTML = tabel('stok', [['Produk', namaP, { s: p => p.nama.toLowerCase(), u: 1 }], ['Stok', lencanaStok, { s: p => p.stok }], ['Minimum', p => fAngka(p.stok_min), { n: 1, s: p => p.stok_min }], ['Rak', p => esc(p.lokasi_gudang) || '-', { s: p => p.lokasi_gudang }], ['Kedaluwarsa', edTeks, { s: p => p.tgl_kedaluwarsa || '9999' }], ['', p => '<div class="aksi"><button class="btn k" data-a="stok-ubah" data-id="' + esc(p.id) + '">Ubah Stok</button><button class="ikon-btn" data-a="stok-riwayat" data-id="' + esc(p.id) + '" aria-label="Riwayat ' + esc(p.nama) + '">' + ik('history') + '</button></div>']], terapkanSaring(saringP('stok'), true), { urut: 1 });
    $('#s-log').innerHTML = tabelLog('log', T('Stok_Log'));
  }
};
const tabelLog = (id, d) => tabel(id, [['Waktu', l => fJam(l.tanggal), { s: l => l.tanggal }], ['Produk', l => esc(l.nama_produk), { u: 1, s: l => l.nama_produk }], ['Jenis', l => '<span class="lencana ' + ({ masuk: 'h', keluar: 'a', opname: 'k', penyesuaian: 'k' }[l.jenis] || '') + '">' + esc(l.jenis) + '</span>'], ['Jumlah', l => (l.stok_sesudah >= l.stok_sebelum ? '+' : '-') + fAngka(l.qty), { n: 1 }], ['Stok', l => fAngka(l.stok_sebelum) + ' → ' + fAngka(l.stok_sesudah), { n: 1 }], ['Alasan', l => esc(l.alasan)], ['Oleh', l => esc(l.user)]], d, { urut: 0, arah: -1, per: 8 });
function formStok(id) {
  const p = ambil('Produk', id), J = [['masuk', 'Stok masuk'], ['keluar', 'Stok keluar (rusak, dipakai)'], ['opname', 'Opname (hitung ulang)'], ['penyesuaian', 'Penyesuaian (+/-)']];
  const d = formulir({
    judul: 'Catat Perubahan Stok', isi: (p ? '<div class="l">' + namaP(p) + '</div><input type="hidden" name="id_produk" value="' + esc(id) + '">' : baris('Produk', pilih('id_produk', [['', 'Pilih produk…'], ...[...T('Produk')].sort((a, b) => a.nama.localeCompare(b.nama)).map(x => [x.id, x.nama + ' (' + fAngka(x.stok) + ')'])]), 'l')) + baris('Jenis', pilih('jenis', J, 'masuk')) + baris('Jumlah', inp('qty', '', 'inputmode="decimal" placeholder="0"'), '', '<span id="fs-hasil" class="num"></span>') + baris('Kedaluwarsa Baru', inp('tgl_kedaluwarsa', '', 'type="date"'), 'fs-masuk', 'Opsional') + (adalah('admin') ? baris('Harga Modal Baru (Rp)', uang('harga_modal', 0), 'fs-masuk', 'Kosongkan bila tidak berubah') : '') + baris('Alasan', inp('alasan', '', 'placeholder="mis. kiriman agen, kemasan rusak"'), 'l'),
    cek: x => !x.id_produk ? ['id_produk', 'Pilih produk.'] : x.qty === '' ? ['qty', 'Jumlah wajib diisi.'] : x.jenis !== 'masuk' && !x.alasan ? ['alasan', 'Alasan wajib diisi.'] : null,
    simpan: x => jalankan('stok.ubah', { ...x, id: idBaru('SL'), qty: dariQty(x.qty) }) && (toast('Stok diperbarui'), true)
  });
  const hit = () => { const x = ambil('Produk', $('[name=id_produk]', d).value), j = $('[name=jenis]', d).value, q = dariQty($('[name=qty]', d).value); $$('.fs-masuk', d).forEach(e => e.hidden = j !== 'masuk'); $('#fs-hasil', d).textContent = x ? 'Stok jadi ' + fAngka(j === 'opname' ? q : x.stok + (j === 'keluar' ? -q : q)) + ' ' + x.satuan : ''; };
  d.addEventListener('input', hit); hit();
}

/* ==================== PELANGGAN & PIUTANG ==================== */
HAL.pelanggan = {
  rangka: () => '<div class="kepala"><div><h1>Pelanggan</h1><p class="redup">Riwayat belanja dan kasbon tiap pelanggan.</p></div><button class="btn p" data-a="plg-baru">' + ik('plus') + 'Tambah Pelanggan</button></div><div class="kartu tumpuk"><div class="cari">' + ik('magnify') + '<input data-i="plg-cari" placeholder="Cari nama atau nomor WhatsApp…" aria-label="Cari pelanggan"></div><div id="c-tabel"></div></div>',
  isi() {
    const q = (S.cariC || '').toLowerCase(), b = {}; T('Transaksi').forEach(t => { if (t.id_pelanggan) { const x = b[t.id_pelanggan] || (b[t.id_pelanggan] = { n: 0, r: 0 }); x.n++; x.r += t.total - t.total_retur; } });
    $('#c-tabel').innerHTML = tabel('plg', [['Nama', c => '<button class="btn t" style="padding:0;text-align:left" data-a="plg-rinci" data-id="' + esc(c.id) + '">' + esc(c.nama) + '</button>', { s: c => c.nama.toLowerCase(), u: 1 }], ['WhatsApp', c => esc(c.no_wa) || '-'], ['Alamat', c => esc(c.alamat) || '-'], ['Belanja 35 hari', c => rp((b[c.id] || {}).r || 0), { n: 1, s: c => (b[c.id] || {}).r || 0 }], ['Kasbon', c => c.total_piutang ? '<b class="kuning">' + rp(c.total_piutang) + '</b>' : '-', { n: 1, s: c => c.total_piutang }], ['', c => '<div class="aksi"><button class="ikon-btn" data-a="plg-ubah" data-id="' + esc(c.id) + '" aria-label="Ubah ' + esc(c.nama) + '">' + ik('pencil-outline') + '</button>' + (adalah('admin') ? '<button class="ikon-btn b" data-a="plg-hapus" data-id="' + esc(c.id) + '" aria-label="Hapus ' + esc(c.nama) + '">' + ik('trash-can-outline') + '</button>' : '') + '</div>']], T('Pelanggan').filter(c => (c.nama + c.no_wa).toLowerCase().includes(q)), { urut: 0, kosong: kosong('account-group-outline', 'Belum ada pelanggan.') });
  }
};
function formPelanggan(c, usai) {
  const id = c ? c.id : idBaru('C'); c = c || {};
  formulir({ judul: c.id ? 'Ubah Pelanggan' : 'Pelanggan Baru', isi: baris('Nama', inp('nama', c.nama, 'maxlength="80"'), 'l') + baris('Nomor WhatsApp', inp('no_wa', c.no_wa, 'type="tel" placeholder="08…"'), 'l') + baris('Alamat', '<textarea class="inp" name="alamat" maxlength="200">' + esc(c.alamat) + '</textarea>', 'l'), cek: x => !x.nama ? ['nama', 'Nama wajib diisi.'] : x.no_wa && !/^0\d{8,14}$/.test(normalWa_(x.no_wa)) ? ['no_wa', 'Nomor WhatsApp tidak valid.'] : null, simpan: x => { if (!jalankan('pelanggan.simpan', { ...x, id })) return false; toast('Pelanggan disimpan'); if (usai) usai(id); } });
}
function rinciPelanggan(id) {
  const c = ambil('Pelanggan', id), t = T('Transaksi').filter(x => x.id_pelanggan === id).sort((a, b) => a.tanggal < b.tanggal ? 1 : -1);
  dialog({ judul: c.nama, isi: '<div class="tumpuk"><p class="redup">' + (esc(c.no_wa) || 'Tanpa nomor WhatsApp') + (c.alamat ? ' • ' + esc(c.alamat) : '') + '</p>' + (c.total_piutang ? '<div class="kembali m num"><span>Sisa kasbon</span><b>' + rp(c.total_piutang) + '</b></div>' : '') + '<h3>Riwayat Transaksi</h3>' + (t.length ? '<div class="lst">' + t.slice(0, 30).map(x => '<button data-a="trx" data-id="' + esc(x.id) + '"><span class="isi"><b class="tebal num">' + esc(x.id.replace('TRX-', '')) + '</b><br><span class="kecil redup">' + fJam(x.tanggal) + '</span></span>' + lencanaTrx(x) + '<b class="num">' + rp(x.total) + '</b></button>').join('') + '</div>' : '<p class="redup">Belum ada transaksi dalam 35 hari terakhir.</p>') + '</div>', kaki: c.total_piutang ? '<button class="btn" data-a="wa-tagih" data-id="' + esc(id) + '">' + ik('whatsapp') + 'Ingatkan</button><button class="btn p" data-a="ke-piutang" data-n="' + esc(c.nama) + '">Bayar Kasbon</button>' : '' });
}
HAL.piutang = {
  rangka: () => '<div><h1>Piutang</h1><p class="redup">Kasbon pelanggan, cicilan, dan jatuh tempo.</p></div><div id="u-kpi"></div><div class="kartu tumpuk"><div class="bar wrap"><div class="cari isi" style="min-width:200px">' + ik('magnify') + '<input data-i="utang-cari" id="u-cari" placeholder="Cari nama pelanggan…" aria-label="Cari pelanggan"></div><div class="chip-baris" id="u-chip"></div></div><div id="u-tabel"></div></div>',
  isi() {
    const f = S.saring.utang || 'berjalan', h = hariIni(), nm = p => (ambil('Pelanggan', p.id_pelanggan) || {}).nama || '(dihapus)', a = T('Piutang'), jalan = a.filter(p => p.sisa > 0), telat = jalan.filter(p => p.jatuh_tempo && p.jatuh_tempo < h), q = (S.cariU || '').toLowerCase();
    $('#u-kpi').innerHTML = kpi([{ i: 'receipt-text-outline', j: 'Piutang Berjalan', n: rp(jumlah(jalan, p => p.sisa)) }, { i: 'account-group-outline', j: 'Pelanggan Berutang', n: new Set(jalan.map(p => p.id_pelanggan)).size }, { i: 'alert-outline', j: 'Lewat Jatuh Tempo', n: rp(jumlah(telat, p => p.sisa)), w: 'm' }, { i: 'cash', j: 'Terbayar Bulan Ini', n: rp(jumlah(T('Piutang_Bayar').filter(x => x.tanggal.slice(0, 7) === h.slice(0, 7)), x => x.nominal)) }]);
    $('#u-chip').innerHTML = [['berjalan', 'Berjalan'], ['telat', 'Lewat tempo'], ['lunas', 'Lunas']].map(x => '<button class="chip ' + (x[0] === f ? 'aktif' : '') + '" data-a="utang-saring" data-v="' + x[0] + '">' + x[1] + '</button>').join('');
    $('#u-tabel').innerHTML = tabel('utang', [['Pelanggan', p => '<button class="btn t" style="padding:0" data-a="plg-rinci" data-id="' + esc(p.id_pelanggan) + '">' + esc(nm(p)) + '</button>', { u: 1, s: nm }], ['Transaksi', p => '<button class="btn t num" style="padding:0" data-a="trx" data-id="' + esc(p.id_transaksi) + '">' + esc(p.id_transaksi.replace('TRX-', '')) + '</button>'], ['Jatuh Tempo', p => '<span class="' + (p.sisa > 0 && p.jatuh_tempo && p.jatuh_tempo < h ? 'merah tebal' : '') + '">' + fTgl(p.jatuh_tempo) + '</span>', { s: p => p.jatuh_tempo || '9999' }], ['Nominal', p => rp(p.nominal), { n: 1, s: p => p.nominal }], ['Terbayar', p => rp(p.terbayar), { n: 1 }], ['Sisa', p => '<b>' + rp(p.sisa) + '</b>', { n: 1, s: p => p.sisa }], ['', p => p.sisa > 0 ? '<div class="aksi"><button class="ikon-btn" data-a="wa-tagih" data-id="' + esc(p.id_pelanggan) + '" aria-label="Ingatkan lewat WhatsApp">' + ik('whatsapp') + '</button><button class="btn k p" data-a="utang-bayar" data-id="' + esc(p.id) + '">Bayar</button></div>' : '<div class="aksi"><span class="lencana h">Lunas</span></div>']], (f === 'lunas' ? a.filter(p => p.sisa <= 0) : f === 'telat' ? telat : jalan).filter(p => nm(p).toLowerCase().includes(q)), { urut: 2, kosong: kosong('check-circle-outline', 'Tidak ada kasbon di daftar ini.') });
  }
};
function formBayarUtang(id) {
  const p = ambil('Piutang', id), c = ambil('Pelanggan', p.id_pelanggan) || {}, r = T('Piutang_Bayar').filter(b => b.id_piutang === id);
  formulir({ judul: 'Bayar Kasbon', isi: '<div class="l kembali m num"><span>' + esc(c.nama || '') + '</span><b>' + rp(p.sisa) + '</b></div>' + baris('Nominal Bayar (Rp)', uang('nominal', p.sisa)) + baris('Metode', pilih('metode', [['tunai', 'Tunai'], ['qris', 'QRIS']])) + (r.length ? '<div class="l"><h3>Riwayat Cicilan</h3><div class="lst">' + r.map(b => '<div class="antara"><span>' + fJam(b.tanggal) + '</span><b class="num">' + rp(b.nominal) + '</b></div>').join('') + '</div></div>' : ''), tombol: 'Terima Pembayaran', cek: x => !x.nominal ? ['nominal', 'Nominal wajib diisi.'] : x.nominal > p.sisa ? ['nominal', 'Melebihi sisa kasbon ' + rp(p.sisa) + '.'] : null, simpan: x => jalankan('piutang.bayar', { ...x, id: idBaru('PB'), id_piutang: id }) && (toast('Pembayaran dicatat'), true) });
}

/* ==================== KEUANGAN ==================== */
HAL.keuangan = {
  rangka: () => '<div class="kepala"><div><h1>Keuangan</h1><p class="redup">Uang tunai, QRIS, dan tutup kasir per shift.</p></div>' + (adalah('admin') ? '<button class="btn p" data-a="mutasi">' + ik('plus') + 'Catat Uang Masuk/Keluar</button>' : '') + '</div><div id="w-atas" class="saring" style="grid-template-columns:repeat(auto-fit,minmax(270px,1fr));align-items:stretch"></div><div class="kartu"><h2>Rekap Shift</h2><div id="w-shift" style="margin-top:14px"></div></div><div class="kartu"><h2>Mutasi Dompet</h2><div id="w-mutasi" style="margin-top:14px"></div></div>',
  isi() {
    const s = shiftSaya(), h = hariIni(), kas = s ? kasShift_({ saring: (n, f) => T(n).filter(f) }, s) : 0;
    $('#w-atas').innerHTML = T('Dompet').map(d => { const m = T('Mutasi_Dompet').filter(x => x.id_dompet === d.id && x.tanggal.slice(0, 10) === h); return '<div class="kartu tumpuk"><div class="bar"><span class="foto ' + (d.id === 'qris' ? 'c2' : '') + '">' + ik(d.id === 'qris' ? 'qrcode' : 'cash') + '</span><div class="isi"><span class="redup kecil">Dompet ' + esc(d.nama) + '</span><div class="num ' + (d.saldo < 0 ? 'merah' : '') + '" style="font-size:24px;font-weight:700">' + rp(d.saldo) + '</div></div></div><div class="bar kecil num"><span class="naik">Masuk ' + rp(jumlah(m, x => x.jenis === 'masuk' ? x.nominal : 0)) + '</span><span class="turun">Keluar ' + rp(jumlah(m, x => x.jenis === 'keluar' ? x.nominal : 0)) + '</span><span class="redup">hari ini</span></div></div>'; }).join('') +
      '<div class="kartu tumpuk"><div class="bar"><span class="foto c1">' + ik('clock-outline') + '</span><div class="isi"><span class="redup kecil">Shift Saya</span><div style="font-size:18px;font-weight:700">' + (s ? 'Buka sejak ' + s.waktu_buka.slice(11, 16) : 'Belum dibuka') + '</div></div></div>' + (s ? '<div class="bar antara num"><span class="kecil redup">Kas seharusnya<br><b style="font-size:17px;color:var(--teks)">' + rp(kas) + '</b></span><button class="btn p" data-a="shift-tutup" data-id="' + esc(s.id) + '">Tutup Kasir</button></div>' : '<button class="btn p" data-a="shift-buka">Buka Shift</button>') + '</div>';
    $('#w-shift').innerHTML = tabel('shift', [['Kasir', x => esc(x.kasir), { u: 1 }], ['Buka', x => fJam(x.waktu_buka), { s: x => x.waktu_buka }], ['Tutup', x => x.waktu_tutup ? fJam(x.waktu_tutup) : '<span class="lencana h">Berjalan</span>'], ['Modal Awal', x => rp(x.modal_awal), { n: 1 }], ['Sistem', x => x.status === 'buka' ? '-' : rp(x.total_sistem), { n: 1 }], ['Fisik', x => x.status === 'buka' ? '-' : rp(x.uang_fisik), { n: 1 }], ['Selisih', x => x.status === 'buka' ? (adalah('admin') && x.kasir !== S.user.username ? '<button class="btn k" data-a="shift-tutup" data-id="' + esc(x.id) + '">Tutup</button>' : '-') : '<b class="' + (x.selisih < 0 ? 'merah' : x.selisih > 0 ? 'kuning' : 'naik') + '">' + (x.selisih > 0 ? '+' : '') + rp(x.selisih) + '</b>', { n: 1 }]], T('Shift'), { urut: 1, arah: -1, per: 6, kosong: kosong('clock-outline', 'Belum ada shift.') });
    $('#w-mutasi').innerHTML = tabel('mutasi', [['Keterangan', x => esc(x.referensi), { u: 1 }], ['Waktu', x => fJam(x.tanggal), { s: x => x.tanggal }], ['Dompet', x => x.id_dompet === 'qris' ? 'QRIS' : 'Tunai', { s: x => x.id_dompet }], ['Nominal', x => '<b class="' + (x.jenis === 'masuk' ? 'naik' : 'turun') + '">' + (x.jenis === 'masuk' ? '+' : '-') + rp(x.nominal) + '</b>', { n: 1, s: x => x.nominal }], ['Oleh', x => esc(x.user)]], T('Mutasi_Dompet'), { urut: 1, arah: -1, kosong: kosong('wallet-outline', 'Belum ada mutasi.') });
  }
};
function formTutupShift(id) {
  const s = ambil('Shift', id), kas = kasShift_({ saring: (n, f) => T(n).filter(f) }, s), P = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500];
  const d = formulir({ judul: 'Tutup Kasir ' + s.kasir, isi: '<div class="l kembali num"><span>Kas seharusnya</span><b>' + rp(kas) + '</b></div><details class="l"><summary class="tebal" style="min-height:44px;line-height:44px;cursor:pointer">Hitung per pecahan</summary><div class="form t">' + P.map(p => baris(fAngka(p) + ' ×', '<input class="inp num" data-pec="' + p + '" inputmode="numeric" placeholder="0 lembar">')).join('') + '</div></details>' + baris('Uang Fisik di Laci (Rp)', uang('uang_fisik', 0), 'l') + '<div class="l" id="ts-beda"></div>' + baris('Catatan', inp('catatan', ''), 'l'), tombol: 'Tutup Kasir', cek: x => $('[name=uang_fisik]', d).value === '' ? ['uang_fisik', 'Hitung dan isi uang fisik.'] : null, simpan: x => jalankan('shift.tutup', { ...x, id }) && (toast('Shift ditutup'), true) });
  d.addEventListener('input', e => { if (e.target.dataset.pec) $('[name=uang_fisik]', d).value = fAngka(jumlah($$('[data-pec]', d), x => dariUang(x.value) * x.dataset.pec)); const b = dariUang($('[name=uang_fisik]', d).value) - kas; $('#ts-beda', d).innerHTML = '<div class="kembali num ' + (b < 0 ? 'm' : '') + '"><span>' + (b < 0 ? 'Kurang' : b > 0 ? 'Lebih' : 'Pas') + '</span><b>' + rp(Math.abs(b)) + '</b></div>'; });
}
const formBukaShift = () => formulir({ judul: 'Buka Shift', isi: baris('Modal Awal di Laci (Rp)', uang('modal_awal', 0, 'autofocus'), 'l', 'Uang kembalian yang sudah ada sebelum jualan dimulai.'), tombol: 'Buka Shift', simpan: x => jalankan('shift.buka', { ...x, id: idBaru('SH') }) && (toast('Shift dibuka'), true) });
const formMutasi = () => formulir({ judul: 'Catat Uang Masuk/Keluar', isi: baris('Jenis', pilih('jenis', [['keluar', 'Uang keluar (belanja, listrik, setor)'], ['masuk', 'Uang masuk (tambahan modal)']])) + baris('Dompet', pilih('id_dompet', [['tunai', 'Tunai'], ['qris', 'QRIS']])) + baris('Nominal (Rp)', uang('nominal', 0), 'l') + baris('Keterangan', inp('referensi', '', 'maxlength="100"'), 'l'), cek: x => !x.nominal ? ['nominal', 'Nominal wajib diisi.'] : !x.referensi ? ['referensi', 'Keterangan wajib diisi.'] : null, simpan: x => jalankan('dompet.mutasi', { ...x, id: idBaru('M') }) && (toast('Mutasi dicatat'), true) });

/* ==================== PESANAN ==================== */
HAL.pesanan = {
  rangka: () => '<div class="kepala"><div><h1>Pesanan Online</h1><p class="redup">Pesanan COD masuk otomatis. Stok dipotong saat Anda menekan Proses.</p></div><button class="btn" data-a="bagi-toko">' + ik('storefront-outline') + 'Bagikan Tautan Toko</button></div><div class="kanban" id="o-isi"></div>',
  isi() {
    const K = [['baru', 'Baru', 'p'], ['diproses', 'Diproses', 'k'], ['diantar', 'Diantar', 'k'], ['selesai', 'Selesai', 'h'], ['batal', 'Batal', 'm']], a = [...T('Pesanan_Online')].sort((x, y) => x.tanggal < y.tanggal ? 1 : -1);
    $('#o-isi').innerHTML = K.map(k => { const d = a.filter(o => o.status === k[0]), T1 = { baru: ['diproses', 'Proses', 'p'], diproses: ['diantar', 'Antar', 'g'], diantar: ['selesai', 'Selesai, uang diterima', 'g'] }[k[0]]; return '<section class="kolom" aria-label="' + k[1] + '"><div class="bar antara"><span class="lencana ' + k[2] + '">' + k[1] + '</span><span class="lencana a num">' + d.length + '</span></div>' + d.slice(0, 15).map(o => '<article class="order"><div class="bar antara"><b class="kecil num">' + esc(o.id.replace('ORD-', '#')) + '</b><span class="kecil redup">' + lalu(o.tanggal) + '</span></div><div><h3>' + esc(o.nama) + '</h3><p class="kecil redup">' + esc(o.alamat) + '</p></div><div class="rinci">' + JSON.parse(o.item || '[]').map(i => esc(i.nama) + ' <b>(' + fAngka(i.qty) + ')</b>').join(', ') + (o.catatan ? '<br><i>' + esc(o.catatan) + '</i>' : '') + '</div><div class="bar antara"><span class="redup">Total COD</span><b class="num">' + rp(o.total) + '</b></div>' + (T1 ? '<button class="btn penuh ' + T1[2] + '" data-a="order" data-id="' + esc(o.id) + '" data-v="' + T1[0] + '">' + T1[1] + '</button><div class="bar"><button class="bulat" data-a="wa-order" data-id="' + esc(o.id) + '" aria-label="Chat WhatsApp ' + esc(o.nama) + '">' + ik('whatsapp') + '</button><button class="btn k b isi" data-a="order-batal" data-id="' + esc(o.id) + '">Batalkan</button></div>' : '') + '</article>').join('') + (d.length ? '' : '<p class="tengah redup kecil" style="padding:12px">Kosong</p>') + '</section>'; }).join('');
  }
};

/* ==================== LAPORAN ==================== */
const L = { tab: 'ringkas', dari: hariIni(-29), sampai: hariIni(), pre: '30', kat: '', kasir: '', mode: 'hari', data: 'penjualan', q: '' };
const PRE = [['0', 'Hari ini'], ['7', '7 hari terakhir'], ['30', '30 hari terakhir'], ['bulan', 'Bulan ini'], ['lalu', 'Bulan lalu'], ['atur', 'Pilih tanggal…']];
/** Definisi tunggal tiap laporan: tabel di layar, Excel, dan PDF memakai kolom & baris yang sama. */
const LAP = {
  penjualan: ['Penjualan', () => [[['No', 't'], ['Tanggal', 'd'], ['Kasir', 't'], ['Pelanggan', 't'], ['Metode', 't'], ['Sumber', 't'], ['Subtotal', 'r'], ['Diskon', 'r'], ['Pajak', 'r'], ['Total', 'r'], ['Retur', 'r'], ['Bersih', 'r'], ['Status', 't']], lapR().r.map(x => [x.t.id.replace('TRX-', ''), x.t.tanggal, x.t.kasir, x.t.nama_pelanggan || 'Umum', WMETODE[x.t.metode_bayar][0], x.t.sumber, x.t.subtotal, x.t.diskon_transaksi, x.t.pajak, x.t.total, x.t.total_retur, Math.round(x.omzet), x.t.status === 'lunas' ? 'Lunas' : 'Belum lunas'])]],
  laba: ['Laba per Produk', () => { const g = {}; lapR().r.forEach(x => x.it.forEach(i => { const a = g[i.id_produk] || (g[i.id_produk] = [i.nama_produk, (ambil('Produk', i.id_produk) || {}).kategori || '-', 0, 0, 0, 0]), b = bersihItem(i, x.t), l = labaItem(i, x.t); a[2] += i.qty - i.qty_retur; a[3] += b; a[4] += b - l; a[5] += l; })); return [[['Produk', 't'], ['Kategori', 't'], ['Terjual', 'n'], ['Penjualan', 'r'], ['Modal', 'r'], ['Laba Kotor', 'r'], ['Margin %', 'n']], Object.values(g).map(a => [a[0], a[1], qty_(a[2]), Math.round(a[3]), Math.round(a[4]), Math.round(a[5]), a[3] ? Math.round(a[5] / a[3] * 1000) / 10 : 0])]; }],
  stok: ['Stok', () => { const a = adalah('admin'); return [[['Produk', 't'], ['Barcode', 't'], ['Kategori', 't'], ['Rak', 't'], ['Stok', 'n'], ['Satuan', 't'], ['Minimum', 'n'], ...(a ? [['Nilai Modal', 'r']] : []), ['Status', 't']], T('Produk').filter(p => !L.kat || p.kategori === L.kat).map(p => [p.nama, p.barcode, p.kategori, p.lokasi_gudang, p.stok, p.satuan, p.stok_min, ...(a ? [Math.round(p.stok * p.harga_modal)] : []), p.stok <= 0 ? 'Habis' : p.stok <= p.stok_min ? 'Menipis' : 'Aman'])]; }],
  kedaluwarsa: ['Kedaluwarsa', () => [[['Produk', 't'], ['Rak', 't'], ['Stok', 'n'], ['Satuan', 't'], ['Kedaluwarsa', 'd'], ['Sisa Hari', 'n'], ['Status', 't']], T('Produk').filter(p => p.tgl_kedaluwarsa && p.stok > 0 && (!L.kat || p.kategori === L.kat)).map(p => { const s = Math.round((new Date(p.tgl_kedaluwarsa + 'T12:00') - new Date(hariIni() + 'T12:00')) / 864e5); return [p.nama, p.lokasi_gudang, p.stok, p.satuan, p.tgl_kedaluwarsa, s, s < 0 ? 'Kedaluwarsa' : p.tgl_kedaluwarsa <= batasEd() ? 'Hampir' : 'Aman']; }).sort((a, b) => a[5] - b[5])]],
  piutang: ['Piutang', () => [[['Pelanggan', 't'], ['Transaksi', 't'], ['Tanggal', 'd'], ['Jatuh Tempo', 'd'], ['Nominal', 'r'], ['Terbayar', 'r'], ['Sisa', 'r'], ['Status', 't']], T('Piutang').map(p => [(ambil('Pelanggan', p.id_pelanggan) || {}).nama || '-', p.id_transaksi.replace('TRX-', ''), p.tanggal, p.jatuh_tempo, p.nominal, p.terbayar, p.sisa, p.sisa > 0 ? 'Belum lunas' : 'Lunas'])]],
  mutasi: ['Mutasi Dompet', () => [[['Tanggal', 'd'], ['Dompet', 't'], ['Keterangan', 't'], ['Masuk', 'r'], ['Keluar', 'r'], ['Oleh', 't']], T('Mutasi_Dompet').filter(m => dalamL(m.tanggal) && (!L.kasir || m.user === L.kasir)).map(m => [m.tanggal, m.id_dompet === 'qris' ? 'QRIS' : 'Tunai', m.referensi, m.jenis === 'masuk' ? m.nominal : 0, m.jenis === 'keluar' ? m.nominal : 0, m.user])]],
  shift: ['Rekap Shift', () => [[['Kasir', 't'], ['Buka', 'd'], ['Tutup', 'd'], ['Modal Awal', 'r'], ['Total Sistem', 'r'], ['Uang Fisik', 'r'], ['Selisih', 'r'], ['Status', 't']], T('Shift').filter(s => dalamL(s.waktu_buka) && (!L.kasir || s.kasir === L.kasir)).map(s => [s.kasir, s.waktu_buka, s.waktu_tutup, s.modal_awal, s.total_sistem, s.uang_fisik, s.selisih, s.status === 'buka' ? 'Berjalan' : 'Tutup'])]]
};
const dalamL = t => { const h = t.slice(0, 10); return h >= L.dari && h <= L.sampai; };
const lapR = () => rangkum(L.dari, L.sampai, L.kat, L.kasir);
const lapBoleh = () => adalah('admin') ? Object.keys(LAP) : ['stok', 'kedaluwarsa'];
/** Data lebih tua dari 35 hari diambil di latar; layar tetap bisa dipakai. */
async function lengkapi(dari) {
  if (!adalah('admin') || dari >= hariIni(-35) || (S.rentang.dari && S.rentang.dari <= dari) || S.muatLama) return;
  S.muatLama = true; gambarHal();
  try { const r = await panggil('laporan.rentang', { dari, sampai: hariIni() }, 120000); mundur(0); gabung(r, true); S.rentang = { dari }; putarUlang(); } catch (e) { toast('Data lama belum bisa dimuat. ' + e.message, 'm'); S.rentang = { dari }; }
  S.muatLama = false; if (S.hal === 'laporan') gambarHal();
}
HAL.laporan = {
  rangka: () => '<div class="kepala"><div><h1>Laporan' + (adalah('admin') ? ' Penjualan & Keuangan' : ' Stok') + '</h1>' + (adalah('admin') ? '<div class="bar" style="margin-top:10px;gap:8px"><button class="chip" data-a="lap-tab" data-v="ringkas">Ringkasan</button><button class="chip" data-a="lap-tab" data-v="data">Data</button></div>' : '') + '</div><div class="bar wrap"><button class="btn" data-a="lap-xlsx">' + ik('file-excel-outline') + 'Unduh Excel</button><button class="btn" data-a="lap-pdf">' + ik('file-pdf-box') + 'Unduh PDF</button></div></div>' + (adalah('admin') ? '<div class="kartu saring"><div class="f"><label>Rentang Tanggal</label>' + pilih('pre', PRE, L.pre, 'data-i="lap" data-k="pre"') + '</div><div class="f lap-tgl"><label>Dari</label>' + inp('dari', L.dari, 'type="date" data-i="lap" data-k="dari"') + '</div><div class="f lap-tgl"><label>Sampai</label>' + inp('sampai', L.sampai, 'type="date" data-i="lap" data-k="sampai"') + '</div><div class="f"><label>Kategori</label><span id="l-kat"></span></div><div class="f"><label>Kasir</label><span id="l-kasir"></span></div></div>' : '') + '<div id="l-isi" class="tumpuk" style="gap:18px"></div>',
  isi(el) {
    if (!adalah('admin')) L.tab = 'data'; if (!lapBoleh().includes(L.data)) L.data = 'stok';
    $$('[data-a=lap-tab]', el).forEach(b => b.classList.toggle('aktif', b.dataset.v === L.tab)); $$('.lap-tgl', el).forEach(e => e.hidden = L.pre !== 'atur');
    if ($('#l-kat')) { $('#l-kat').innerHTML = pilih('kat', [['', 'Semua Kategori'], ...daftarKategori()], L.kat, 'data-i="lap" data-k="kat" aria-label="Kategori"'); $('#l-kasir').innerHTML = pilih('kasir', [['', 'Semua Kasir'], ...T('Pengguna').map(u => [u.username, u.nama])], L.kasir, 'data-i="lap" data-k="kasir" aria-label="Kasir"'); }
    const w = $('#l-isi', el), n = hariAntara(L.dari, L.sampai).length, d0 = new Date(L.dari + 'T12:00'); d0.setDate(d0.getDate() - n); const pd = tglStr(d0), ps = (d => { d.setDate(d.getDate() - 1); return tglStr(d); })(new Date(L.dari + 'T12:00'));
    const siapB = pd >= hariIni(-35) || (S.rentang.dari && S.rentang.dari <= pd), banding = (x, y) => siapB ? ubahan(x, y, 'dari periode lalu') : 'Memuat pembanding…';
    const muat = S.muatLama && L.dari < hariIni(-35) ? '<div class="pita">' + ik('sync') + '<span class="isi" style="padding:8px 0">Memuat data lama, angka akan diperbarui…</span></div>' : '';
    if (L.tab === 'data') {
      const [kol, br] = LAP[L.data][1](), q = L.q.toLowerCase(), f = (v, j) => j === 'r' ? rp(v) : j === 'n' ? fAngka(v) : j === 'd' ? (v ? (v.length > 10 ? fJam(v) : fTgl(v)) : '-') : esc(v || '-');
      if (!$('#l-cari')) w.innerHTML = '<div id="l-muat"></div><div class="kartu tumpuk"><div class="chip-baris" id="l-chip"></div><div class="cari">' + ik('magnify') + '<input id="l-cari" data-i="lap" data-k="q" placeholder="Cari di tabel…" aria-label="Cari di tabel" value="' + esc(L.q) + '"></div><div id="l-tabel"></div></div>';
      $('#l-muat').innerHTML = muat; $('#l-chip').innerHTML = lapBoleh().map(k => '<button class="chip ' + (k === L.data ? 'aktif' : '') + '" data-a="lap-data" data-v="' + k + '">' + LAP[k][0] + '</button>').join('');
      const hasil = br.filter(r => !q || r.join(' ').toLowerCase().includes(q)), jml = kol.map((k, i) => k[1] === 'r' ? jumlah(hasil, r => r[i]) : null), ut = L.data === 'penjualan' ? [1, -1] : L.data === 'laba' ? [5, -1] : L.data === 'mutasi' ? [0, -1] : L.data === 'shift' ? [1, -1] : [L.data === 'kedaluwarsa' ? 5 : 0, 1];
      $('#l-tabel').innerHTML = tabel('lap-' + L.data, kol.map((k, i) => [k[0], r => f(r[i], k[1]), { n: k[1] === 'r' || k[1] === 'n', s: r => typeof r[i] === 'string' ? r[i].toLowerCase() : r[i], u: i === 0 }]), hasil, { urut: ut[0], arah: ut[1], per: 15, kosong: kosong('chart-bar', 'Tidak ada data pada rentang ini.') }) + (hasil.length ? '<p class="num" style="margin-top:12px"><b>Jumlah:</b> ' + kol.map((k, i) => jml[i] === null || /Harga/.test(k[0]) ? '' : k[0] + ' <b>' + rp(jml[i]) + '</b>').filter(Boolean).join(' • ') + '</p>' : '');
    } else {
      const a = lapR(), b = rangkum(pd, ps, L.kat, L.kasir), pt = T('Piutang').filter(p => p.sisa > 0), top = terlaris(a.r, 5);
      w.innerHTML = muat + kpi([{ i: 'cash', j: 'Total Penjualan', n: rp(a.omzet), d: banding(a.omzet, b.omzet) }, { i: 'wallet-outline', j: 'Laba Kotor', n: rp(a.laba), d: banding(a.laba, b.laba) }, { i: 'receipt-text-outline', j: 'Piutang Berjalan', n: rp(jumlah(pt, p => p.sisa)), d: pt.length + ' kasbon', w: 'k' }, { i: 'cart-outline', j: 'Total Transaksi', n: fAngka(a.n), d: banding(a.n, b.n) }]) +
        '<div class="kartu"><div class="kepala" style="margin-bottom:12px"><div><h2>Tren Penjualan</h2><p class="kecil redup">' + fTgl(L.dari) + ' sampai ' + fTgl(L.sampai) + '</p></div><div class="seg" role="group" aria-label="Kelompok waktu">' + [['hari', 'Harian'], ['minggu', 'Mingguan'], ['bulan', 'Bulanan']].map(m => '<button data-a="lap-mode" data-v="' + m[0] + '" class="' + (m[0] === L.mode ? 'aktif' : '') + '">' + m[1] + '</button>').join('') + '</div></div>' + garis(tren(a.r, L.dari, L.sampai, L.mode), 250) + '</div>' +
        '<div class="dua"><div class="kartu"><h2>Produk Terlaris</h2><p class="kecil redup" style="margin-bottom:16px">5 barang dengan penjualan tertinggi</p>' + (top.length ? hbar(top) : kosong('chart-bar', 'Belum ada penjualan.')) + '</div><div class="kartu"><h2>Metode Pembayaran</h2><p class="kecil redup" style="margin-bottom:16px">Berdasarkan jumlah transaksi</p>' + donat(porsiMetode(a.r), fAngka(a.n), 'Transaksi') + '</div></div>';
      lengkapi(pd);
    }
    lengkapi(L.dari);
  }
};
function aturRentang(k, v) {
  L[k] = v; const h = new Date();
  if (k === 'pre' && v !== 'atur') { L.sampai = hariIni(); L.dari = v === 'bulan' ? hariIni().slice(0, 8) + '01' : v === 'lalu' ? tglStr(new Date(h.getFullYear(), h.getMonth() - 1, 1)) : hariIni(v === '0' ? 0 : 1 - v); if (v === 'lalu') L.sampai = tglStr(new Date(h.getFullYear(), h.getMonth(), 0)); }
  if (L.dari > L.sampai) { L.sampai = L.dari; const e = $('[data-k=sampai]'); if (e) e.value = L.sampai; }
}
/* ---- XLSX asli (OOXML) ditulis langsung di browser, tanpa pustaka ---- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ c >>> 1 : c >>> 1; t[n] = c >>> 0; } return b => { let c = ~0; for (let i = 0; i < b.length; i++) c = t[(c ^ b[i]) & 255] ^ c >>> 8; return ~c >>> 0; }; })();
function zip(berkas) {
  const bag = [], pusat = []; let pos = 0; const en = new TextEncoder(), u = (n, b) => { const a = []; for (let i = 0; i < b; i++) a.push(n >>> 8 * i & 255); return a; };
  berkas.forEach(([n, s]) => { const nm = en.encode(n), d = en.encode(s), c = CRC(d), h = [...u(20, 2), 0, 0, 0, 0, 0, 0, 33, 90, ...u(c, 4), ...u(d.length, 4), ...u(d.length, 4), ...u(nm.length, 2), 0, 0]; bag.push(new Uint8Array([80, 75, 3, 4, ...h]), nm, d); pusat.push(new Uint8Array([80, 75, 1, 2, 20, 0, ...h, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u(pos, 4)]), nm); pos += 30 + nm.length + d.length; });
  const uk = pusat.reduce((n, x) => n + x.length, 0); return new Blob([...bag, ...pusat, new Uint8Array([80, 75, 5, 6, 0, 0, 0, 0, ...u(berkas.length, 2), ...u(berkas.length, 2), ...u(uk, 4), ...u(pos, 4), 0, 0])], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
function xlsx(lembar) {
  const X = s => String(s === undefined || s === null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), H = '<' + '?xml version="1.0" encoding="UTF-8" standalone="yes"?' + '>', NS = 'http:/' + '/schemas.openxmlformats.org/', kl = i => (i > 25 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + i % 26);
  const sh = lembar.map(([, kol, br]) => H + '<worksheet xmlns="' + NS + 'spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' + kol.map((k, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + Math.min(42, Math.max(k[0].length + 3, ...br.slice(0, 200).map(r => String(r[i] === undefined ? '' : r[i]).length + 2))) + '" customWidth="1"/>').join('') + '</cols><sheetData>' + [kol.map(k => k[0]), ...br].map((r, y) => '<row r="' + (y + 1) + '">' + r.map((v, i) => typeof v === 'number' ? '<c r="' + kl(i) + (y + 1) + '" s="2"><v>' + v + '</v></c>' : '<c r="' + kl(i) + (y + 1) + '" t="inlineStr"' + (y ? '' : ' s="1"') + '><is><t xml:space="preserve">' + X(v) + '</t></is></c>').join('') + '</row>').join('') + '</sheetData><autoFilter ref="A1:' + kl(kol.length - 1) + (br.length + 1) + '"/></worksheet>');
  return zip([['[Content_Types].xml', H + '<Types xmlns="' + NS + 'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sh.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>'],
  ['_rels/.rels', H + '<Relationships xmlns="' + NS + 'package/2006/relationships"><Relationship Id="rId1" Type="' + NS + 'officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
  ['xl/workbook.xml', H + '<workbook xmlns="' + NS + 'spreadsheetml/2006/main" xmlns:r="' + NS + 'officeDocument/2006/relationships"><sheets>' + lembar.map((l, i) => '<sheet name="' + X(l[0]).slice(0, 31) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>'],
  ['xl/_rels/workbook.xml.rels', H + '<Relationships xmlns="' + NS + 'package/2006/relationships">' + sh.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + NS + 'officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '<Relationship Id="rId99" Type="' + NS + 'officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
  ['xl/styles.xml', H + '<styleSheet xmlns="' + NS + 'spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE0F2F0"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/><xf numFmtId="3" applyNumberFormat="1"/></cellXfs></styleSheet>'],
  ...sh.map((s, i) => ['xl/worksheets/sheet' + (i + 1) + '.xml', s])]);
}
function unduh(blob, nama) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = nama; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000); toast(nama + ' diunduh'); }
/** Baca .xlsx/.csv untuk impor produk. */
async function bacaTabel(f) {
  if (/\.csv$/i.test(f.name)) { const s = (await f.text()).replace(/^\ufeff/, ''), p = (s.split('\n')[0].match(/;/g) || []).length > (s.split('\n')[0].match(/,/g) || []).length ? ';' : ',', o = [[]]; let c = '', q = false; for (let i = 0; i < s.length; i++) { const k = s[i]; if (q) { if (k === '"') { if (s[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += k; } else if (k === '"') q = true; else if (k === p) { o[o.length - 1].push(c); c = ''; } else if (k === '\n') { o[o.length - 1].push(c.replace(/\r$/, '')); c = ''; o.push([]); } else c += k; } o[o.length - 1].push(c); return o.filter(r => r.join('').trim()); }
  if (!/\.xlsx$/i.test(f.name)) throw new Error('Pakai berkas .xlsx atau .csv.');
  const b = new Uint8Array(await f.arrayBuffer()), v = new DataView(b.buffer), z = {}; let e = b.length - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw new Error('Berkas Excel rusak.');
  let p = v.getUint32(e + 16, true); for (let i = v.getUint16(e + 10, true); i--;) { const nl = v.getUint16(p + 28, true); z[new TextDecoder().decode(b.subarray(p + 46, p + 46 + nl))] = [v.getUint16(p + 10, true), v.getUint32(p + 20, true), v.getUint32(p + 42, true)]; p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true); }
  const buka = async n => { const x = z[n]; if (!x) return null; const m = x[2] + 30 + v.getUint16(x[2] + 26, true) + v.getUint16(x[2] + 28, true), d = b.subarray(m, m + x[1]), t = x[0] ? await new Response(new Blob([d]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() : new TextDecoder().decode(d); return new DOMParser().parseFromString(t, 'text/xml'); };
  const teks = n => [...n.getElementsByTagName('t')].map(t => t.textContent).join(''), ss = await buka('xl/sharedStrings.xml'), si = ss ? [...ss.getElementsByTagName('si')].map(teks) : [], sh = await buka(Object.keys(z).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0]);
  return [...sh.getElementsByTagName('row')].map(r => { const o = []; [...r.getElementsByTagName('c')].forEach((c, n) => { const ref = (c.getAttribute('r') || '').replace(/\d/g, ''), i = ref ? [...ref].reduce((a, k) => a * 26 + k.charCodeAt(0) - 64, 0) - 1 : n, t = c.getAttribute('t'), w = c.getElementsByTagName('v')[0]; o[i] = t === 's' ? si[+w.textContent] : t === 'inlineStr' ? teks(c) : w ? w.textContent : ''; }); return Array.from(o, x => x === undefined ? '' : x); }).filter(r => r.join('').trim());
}
/* ---- PDF tabel A4 mendatar, ditulis langsung ---- */
function pdf(judul, sub, lembar) {
  const PW = 842, PH = 595, M = 32, hl = []; let y = 0, s = '';
  const lb = (t, z, b) => { let n = 0; for (const c of t) n += /[ilI.,:;'|!]/.test(c) ? .27 : /[mwMW]/.test(c) ? .85 : /[A-Z]/.test(c) ? .68 : c === ' ' ? .28 : .555; return n * z * (b ? 1.04 : 1); };
  const E = t => String(t).replace(/[–—]/g, '-').replace(/≥/g, '>=').replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/[\\()]/g, '\\$&');
  const tls = (t, x, yy, z, b) => { s += 'BT /F' + (b ? 2 : 1) + ' ' + z + ' Tf ' + x.toFixed(1) + ' ' + yy.toFixed(1) + ' Td (' + E(t) + ') Tj ET\n'; }, baru = () => { if (s) hl.push(s); s = ''; y = PH - M; }, muat = (t, w, z) => { t = String(t); if (lb(t, z) <= w) return t; while (t && lb(t + '..', z) > w) t = t.slice(0, -1); return t + '..'; };
  baru(); s += '0.18 0.61 0.58 rg\n'; tls(judul, M, y - 8, 16, 1); s += '0 0 0 rg\n'; tls(sub, M, y - 24, 9); y -= 46;
  lembar.forEach(([nm, kol, br]) => {
    const kn = k => k[1] === 'r' || k[1] === 'n', f = (v, k) => k[1] === 'r' ? fAngka(v) : k[1] === 'n' ? fAngka(v) : k[1] === 'd' ? (v ? (v.length > 10 ? fJam(v) : fTgl(v)) : '-') : String(v || '-'), Z = kol.length > 10 ? 7 : 8.5;
    let w = kol.map((k, i) => Math.min(190, Math.max(lb(k[0], Z, 1), ...br.slice(0, 150).map(r => lb(f(r[i], k), Z))) + 12)); const tw = w.reduce((a, b) => a + b, 0), sk = (PW - 2 * M) / tw; w = w.map(x => x * sk);
    const kep = () => { s += '0.88 0.95 0.94 rg ' + M + ' ' + (y - 15) + ' ' + (PW - 2 * M) + ' 18 re f 0 0 0 rg\n'; let x = M; kol.forEach((k, i) => { const t = muat(k[0], w[i] - 6, Z); tls(t, kn(k) ? x + w[i] - 5 - lb(t, Z, 1) : x + 5, y - 9, Z, 1); x += w[i]; }); y -= 18; };
    if (y < 120) baru(); tls(nm + ' (' + br.length + ' baris)', M, y, 11, 1); y -= 10; kep();
    br.forEach(r => { if (y < M + 24) { baru(); kep(); } let x = M; kol.forEach((k, i) => { const t = muat(f(r[i], k), w[i] - 8, Z); tls(t, kn(k) ? x + w[i] - 5 - lb(t, Z) : x + 5, y - 10, Z); x += w[i]; }); y -= 15; s += '0.89 0.93 0.92 RG 0.5 w ' + M + ' ' + y + ' m ' + (PW - M) + ' ' + y + ' l S\n'; });
    const tot = kol.map((k, i) => k[1] === 'r' ? f(jumlah(br, r => r[i]), k) : i === 0 ? 'Jumlah' : ''); if (br.length && kol.some(k => k[1] === 'r')) { let x = M; tot.forEach((t, i) => { if (t) tls(t, kn(kol[i]) ? x + w[i] - 5 - lb(t, Z, 1) : x + 5, y - 11, Z, 1); x += w[i]; }); y -= 16; } y -= 24;
  });
  baru(); const o = ['<</Type/Catalog/Pages 2 0 R>>', '', '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>', '<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold/Encoding/WinAnsiEncoding>>'], kids = [];
  hl.forEach((h, i) => { h += 'BT /F1 8 Tf ' + (PW - M - 70) + ' 16 Td (Halaman ' + (i + 1) + ' dari ' + hl.length + ') Tj ET\n'; o.push('<</Length ' + h.length + '>>\nstream\n' + h + 'endstream'); o.push('<</Type/Page/Parent 2 0 R/MediaBox[0 0 ' + PW + ' ' + PH + ']/Contents ' + o.length + ' 0 R/Resources<</Font<</F1 3 0 R/F2 4 0 R>>>>>>'); kids.push(o.length + ' 0 R'); });
  o[1] = '<</Type/Pages/Kids[' + kids.join(' ') + ']/Count ' + kids.length + '>>'; let t = '%PDF-1.4\n'; const ps = o.map((x, i) => { const p = t.length; t += (i + 1) + ' 0 obj\n' + x + '\nendobj\n'; return p; }), xr = t.length;
  t += 'xref\n0 ' + (o.length + 1) + '\n0000000000 65535 f \n' + ps.map(p => String(p).padStart(10, '0') + ' 00000 n \n').join('') + 'trailer<</Size ' + (o.length + 1) + '/Root 1 0 R>>\nstartxref\n' + xr + '\n%%EOF';
  return new Blob([Uint8Array.from(t, c => c.charCodeAt(0))], { type: 'application/pdf' });
}
function lembarLap() { return (L.tab === 'data' ? [L.data] : lapBoleh()).map(k => { const [a, b] = LAP[k][1](); return [LAP[k][0], a, b]; }); }
const namaLap = x => 'Laporan ' + (L.tab === 'data' ? LAP[L.data][0] : 'QWarung') + ' ' + L.dari + ' sd ' + L.sampai + '.' + x;

/* ==================== RETUR, DISKON, PENGGUNA ==================== */
HAL.retur = {
  rangka: () => '<div class="kepala"><div><h1>Retur</h1><p class="redup">Barang kembali ke stok, uang dan kasbon ikut disesuaikan.</p></div><button class="btn p" data-a="retur-baru">' + ik('keyboard-return') + 'Buat Retur</button></div><div class="kartu" id="r-tabel"></div>',
  isi() { $('#r-tabel').innerHTML = tabel('retur', [['Transaksi', r => '<b class="num">' + esc(r.id_transaksi.replace('TRX-', '')) + '</b>', { u: 1 }], ['Waktu', r => fJam(r.tanggal), { s: r => r.tanggal }], ['Barang', r => JSON.parse(r.item || '[]').map(i => esc(i.nama) + ' (' + fAngka(i.qty) + ')').join(', ')], ['Nilai', r => rp(r.nominal), { n: 1 }], ['Uang Kembali', r => rp(r.uang_kembali), { n: 1 }], ['Stok', r => r.kembali_stok ? '<span class="lencana h">Kembali</span>' : '<span class="lencana m">Rusak</span>'], ['Alasan', r => esc(r.alasan)]], T('Retur'), { urut: 1, arah: -1, kosong: kosong('keyboard-return', 'Belum ada retur.') }); }
};
function pilihTrxRetur() {
  const isi = q => T('Transaksi').filter(t => t.total_retur < t.total && (t.id + t.nama_pelanggan).toLowerCase().includes(q.toLowerCase())).sort((a, b) => a.tanggal < b.tanggal ? 1 : -1).slice(0, 20).map(t => '<button data-a="retur-dari" data-id="' + esc(t.id) + '"><span class="isi"><b class="num">' + esc(t.id.replace('TRX-', '')) + '</b><br><span class="kecil redup">' + fJam(t.tanggal) + ' • ' + esc(t.nama_pelanggan || 'Umum') + '</span></span><b class="num">' + rp(t.total) + '</b></button>').join('') || kosong('receipt-text-outline', 'Transaksi tidak ditemukan.');
  const d = dialog({ judul: 'Pilih Transaksi', isi: '<div class="cari">' + ik('magnify') + '<input placeholder="Nomor struk atau nama pelanggan…" aria-label="Cari transaksi"></div><div class="lst" style="margin-top:10px">' + isi('') + '</div>' }); $('input', d).oninput = e => { $('.lst', d).innerHTML = isi(e.target.value); };
}
function formRetur(id) {
  const t = ambil('Transaksi', id), it = (itemPerTrx().get(id) || []).filter(i => i.qty > i.qty_retur);
  const d = formulir({ judul: 'Retur ' + id.replace('TRX-', ''), tombol: 'Proses Retur', isi: '<div class="l lst">' + it.map(i => '<div><span class="isi"><b class="tebal">' + esc(i.nama_produk) + '</b><br><span class="kecil redup num">Dibeli ' + fAngka(i.qty - i.qty_retur) + ' × ' + rp(i.harga_satuan) + '</span></span><input class="inp num" style="width:90px" data-rt="' + esc(i.id) + '" data-maks="' + (i.qty - i.qty_retur) + '" inputmode="decimal" placeholder="0" aria-label="Jumlah retur ' + esc(i.nama_produk) + '"></div>').join('') + '</div>' + baris('Kondisi Barang', pilih('kondisi', [['baik', 'Baik, kembali ke stok'], ['rusak', 'Rusak, tidak masuk stok']])) + baris('Uang Kembali Dari', pilih('dompet', [['tunai', 'Tunai'], ['qris', 'QRIS']], t.metode_bayar)) + baris('Alasan', inp('alasan', ''), 'l') + (t.status !== 'lunas' ? '<p class="l kecil redup">Transaksi kasbon: nilai retur memotong sisa utang lebih dulu.</p>' : ''),
    cek: x => { const p = $$('[data-rt]', d); if (!p.some(e => dariQty(e.value) > 0)) return ['', 'Isi jumlah barang yang diretur.']; const l = p.find(e => dariQty(e.value) > Number(e.dataset.maks)); return l ? ['', 'Jumlah retur melebihi yang dibeli.'] : !x.alasan ? ['alasan', 'Alasan wajib diisi.'] : null; },
    simpan: x => { if (!jalankan('retur.buat', { id: idBaru('RT'), id_transaksi: id, items: $$('[data-rt]', d).map(e => ({ id_item: e.dataset.rt, qty: dariQty(e.value) })).filter(i => i.qty > 0), kembali_stok: x.kondisi === 'baik', dompet: x.dompet, alasan: x.alasan })) return false; toast('Retur diproses'); $$('#lapisan .tirai').forEach(w => w !== d && tutup(w)); } });
}
const diskonAktif = () => { const h = hariIni(); return T('Diskon').filter(d => d.aktif && (!d.mulai || d.mulai <= h) && (!d.selesai || d.selesai >= h)); };
HAL.diskon = {
  rangka: () => '<div class="kepala"><div><h1>Diskon</h1><p class="redup">Promo aktif muncul sebagai pilihan cepat di layar kasir.</p></div><button class="btn p" data-a="diskon-ubah">' + ik('plus') + 'Tambah Diskon</button></div><div class="kartu" id="x-tabel"></div>',
  isi() { $('#x-tabel').innerHTML = tabel('diskon', [['Nama', d => esc(d.nama), { u: 1, s: d => d.nama }], ['Nilai', d => d.jenis === 'persen' ? fAngka(d.nilai) + '%' : rp(d.nilai), { n: 1 }], ['Min. Belanja', d => d.min_belanja ? rp(d.min_belanja) : '-', { n: 1 }], ['Berlaku', d => d.mulai || d.selesai ? (d.mulai ? fTgl(d.mulai) : 'Sekarang') + ' – ' + (d.selesai ? fTgl(d.selesai) : 'seterusnya') : 'Selalu'], ['Status', d => diskonAktif().includes(d) ? '<span class="lencana h">Aktif</span>' : '<span class="lencana a">Tidak aktif</span>'], ['', d => '<div class="aksi"><button class="ikon-btn" data-a="diskon-ubah" data-id="' + esc(d.id) + '" aria-label="Ubah ' + esc(d.nama) + '">' + ik('pencil-outline') + '</button><button class="ikon-btn b" data-a="diskon-hapus" data-id="' + esc(d.id) + '" aria-label="Hapus ' + esc(d.nama) + '">' + ik('trash-can-outline') + '</button></div>']], T('Diskon'), { urut: 0, kosong: kosong('tag-outline', 'Belum ada diskon.') }); }
};
function formDiskon(id) { const v = ambil('Diskon', id) || { jenis: 'persen', aktif: true }; formulir({ judul: id ? 'Ubah Diskon' : 'Tambah Diskon', isi: baris('Nama', inp('nama', v.nama, 'placeholder="mis. Promo Jumat"'), 'l') + baris('Jenis', pilih('jenis', [['persen', 'Persen (%)'], ['nominal', 'Nominal (Rp)']], v.jenis)) + baris('Nilai', uang('nilai', v.nilai)) + baris('Minimal Belanja (Rp)', uang('min_belanja', v.min_belanja), 'l') + baris('Mulai', inp('mulai', v.mulai, 'type="date"')) + baris('Selesai', inp('selesai', v.selesai, 'type="date"')) + '<label class="l bar" style="min-height:44px"><input type="checkbox" name="aktif" ' + (v.aktif ? 'checked' : '') + ' style="width:20px;height:20px;accent-color:var(--primer-gelap)">Aktif</label>', simpan: x => jalankan('diskon.simpan', { ...x, id: id || idBaru('D') }) && (toast('Diskon disimpan'), true) }); }
HAL.pengguna = {
  rangka: () => '<div class="kepala"><div><h1>Pengguna</h1><p class="redup">Hak akses mengikuti peran masing-masing.</p></div><button class="btn p" data-a="user-ubah">' + ik('plus') + 'Tambah Pengguna</button></div><div class="kartu" id="g-tabel"></div><div class="kartu"><h2>Catatan Aktivitas Sensitif</h2><div id="g-log" style="margin-top:14px"></div></div>',
  isi() {
    $('#g-tabel').innerHTML = tabel('user', [['Nama', u => '<div class="bar"><span class="avatar" style="background:var(--primer-lembut);color:var(--aksen-teks)">' + esc(u.nama.charAt(0)) + '</span><b class="tebal">' + esc(u.nama) + '</b></div>', { u: 1, s: u => u.nama }], ['Username', u => esc(u.username)], ['Peran', u => '<span class="lencana">' + PERAN[u.peran] + '</span>'], ['Status', u => u.aktif ? '<span class="lencana h">Aktif</span>' : '<span class="lencana m">Nonaktif</span>'], ['', u => '<div class="aksi"><button class="btn k" data-a="user-ubah" data-id="' + esc(u.id) + '">Ubah</button></div>']], T('Pengguna'), { urut: 0 });
    $('#g-log').innerHTML = tabel('audit', [['Waktu', a => fJam(a.tanggal), { s: a => a.tanggal }], ['Aksi', a => '<span class="lencana a">' + esc(a.aksi) + '</span>'], ['Rincian', a => esc(a.detail), { u: 1 }], ['Oleh', a => esc(a.user)]], T('Audit_Log'), { urut: 0, arah: -1 });
  }
};
function formUser(id) {
  const u = ambil('Pengguna', id) || { peran: 'kasir', aktif: true };
  formulir({ judul: id ? 'Ubah Pengguna' : 'Tambah Pengguna', isi: baris('Nama', inp('nama', u.nama)) + baris('Username', inp('username', u.username, (id ? 'readonly ' : '') + 'autocapitalize="none" autocomplete="off"')) + baris('Peran', pilih('peran', Object.entries(PERAN), u.peran), 'l') + baris(id ? 'Kata Sandi Baru' : 'Kata Sandi', '<input class="inp" type="password" name="sandi" autocomplete="new-password">', 'l', id ? 'Kosongkan bila tidak diganti' : 'Minimal 6 karakter') + '<label class="l bar" style="min-height:44px"><input type="checkbox" name="aktif" ' + (u.aktif ? 'checked' : '') + ' style="width:20px;height:20px;accent-color:var(--primer-gelap)">Akun aktif</label>',
    cek: x => !x.nama ? ['nama', 'Nama wajib diisi.'] : !/^[a-z0-9_.]{3,30}$/.test(x.username.toLowerCase()) ? ['username', 'Minimal 3 karakter: huruf, angka, titik, garis bawah.'] : (!id || x.sandi) && x.sandi.length < 6 ? ['sandi', 'Minimal 6 karakter.'] : null,
    simpan: async x => { await panggil('pengguna.simpan', { ...x, baru: !id }); toast('Pengguna disimpan'); if (x.sandi && id === S.user.username) return keluar('Sandi Anda berubah. Silakan masuk lagi.'); sinkron(); } });
}

/* ==================== PENGATURAN ==================== */
HAL.pengaturan = {
  rangka: () => '<div><h1>Pengaturan</h1></div><div class="dua" style="align-items:start"><form class="kartu form" id="f-atur" novalidate></form><div class="tumpuk"><div class="kartu tumpuk"><h2>Warung Online</h2><p class="redup kecil">Bagikan tautan ini agar pelanggan memesan sendiri dan bayar di tempat.</p><div id="a-toko"></div></div><div class="kartu tumpuk"><h2>Tampilan</h2><div class="bar antara"><span>Mode gelap</span><button class="sakelar" role="switch" data-a="tema" aria-label="Mode gelap"></button></div></div><div class="kartu tumpuk"><h2>Data & Migrasi</h2><div class="f"><label>Tautan spreadsheet lama</label><input class="inp" id="mg-src" placeholder="Tempel tautan Google Sheets…"><small>Spreadsheet lama hanya dibaca, tidak pernah diubah.</small></div><div class="bar wrap"><button class="btn" data-a="mg-pindai">Pindai Dulu</button><button class="btn p" data-a="mg-jalan" id="mg-jalan" disabled>Jalankan Migrasi</button></div><div id="mg-hasil"></div><hr style="width:100%;border:0;border-top:1px solid var(--garis)"><button class="btn" data-a="segarkan-db">' + ik('sync') + 'Muat Ulang dari Google Sheets</button><p class="redup kecil">Tekan bila Anda mengedit data langsung di spreadsheet.</p><button class="btn b" data-a="hapus-contoh" id="a-contoh">Hapus Produk Contoh</button></div><div class="kartu tumpuk"><h2>Integrasi</h2><div id="a-info" class="lst"><div class="rangka"></div></div></div></div></div>',
  isi(el) {
    const f = $('#f-atur'); $('[data-a=tema]', el).setAttribute('aria-checked', document.documentElement.dataset.theme === 'dark'); $('#a-contoh').hidden = !T('Produk').some(p => p.id.startsWith('P-CTH-'));
    if (!f.contains(document.activeElement) || !f.children.length) {
      f.innerHTML = '<h2 class="l">Identitas Toko</h2>' + baris('Nama Toko', inp('nama_toko', atur('nama_toko')), 'l') + baris('Alamat', '<textarea class="inp" name="alamat">' + esc(atur('alamat')) + '</textarea>', 'l') + baris('Telepon / WA Toko', inp('telepon', atur('telepon'), 'type="tel"')) + baris('Pajak (%)', inp('tarif_pajak', atur('tarif_pajak'), 'inputmode="decimal"'), '', '0 bila tanpa pajak') + '<h2 class="l">Struk</h2>' + baris('Teks Atas', inp('header_struk', atur('header_struk'))) + baris('Kertas', pilih('ukuran_printer', [['58', '58 mm'], ['80', '80 mm']], atur('ukuran_printer'))) + baris('Teks Bawah', '<textarea class="inp" name="footer_struk">' + esc(atur('footer_struk')) + '</textarea>', 'l') + '<h2 class="l">Penjualan & Stok</h2>' + baris('Gambar QRIS', '<div class="bar"><span id="a-qris">' + (atur('qris_url') ? '<img src="' + esc(atur('qris_url')) + '" alt="QRIS" style="height:64px;border-radius:8px">' : '<span class="redup">Belum ada</span>') + '</span><input type="hidden" name="qris_url" value="' + esc(atur('qris_url')) + '"><button type="button" class="btn k" data-a="qris">' + ik('upload') + 'Unggah</button></div>', 'l') + baris('Kategori Produk', inp('kategori', atur('kategori')), 'l', 'Pisahkan dengan koma') + baris('Peringatan Kedaluwarsa (hari)', inp('hari_kedaluwarsa', atur('hari_kedaluwarsa'), 'inputmode="numeric"')) + baris('Warung Online', pilih('toko_online_buka', [['YA', 'Buka'], ['TIDAK', 'Tutup']], atur('toko_online_buka'))) + '<h2 class="l">Ringkasan Harian</h2>' + baris('WhatsApp Pemilik', inp('wa_pemilik', atur('wa_pemilik'), 'type="tel"'), '', 'Butuh token Fonnte') + baris('Email Pemilik', inp('email_notif', atur('email_notif'), 'type="email"'), '', 'Cadangan bila WA tidak aktif') + '<button class="btn p l">Simpan Pengaturan</button>';
      rapikanLabel(f); f.onsubmit = e => { e.preventDefault(); const v = {}; $$('[name]', f).forEach(i => v[i.name] = i.value.trim()); v.tarif_pajak = v.tarif_pajak.replace(',', '.') || '0'; document.activeElement.blur(); if (jalankan('pengaturan.simpan', v)) toast('Pengaturan disimpan'); };
    }
    if (!S.info && !S.infoMuat) { S.infoMuat = true; panggil('sistem.info', {}).then(r => { S.info = r; gambarInfo(); }).catch(() => { $('#a-info').innerHTML = '<p class="redup">Tidak bisa dimuat saat offline.</p>'; }).finally(() => S.infoMuat = false); } gambarInfo();
  }
};
const urlToko = () => (DI_GAS ? (S.info || {}).url || '' : location.origin + location.pathname) + '#toko' + (DI_GAS || API_TETAP ? '' : '=' + idWarung());
function gambarInfo() {
  const i = S.info; if ($('#a-toko')) $('#a-toko').innerHTML = !DI_GAS || i ? '<div class="bar"><input class="inp" readonly value="' + esc(urlToko()) + '" aria-label="Tautan toko"><button class="btn k" data-a="salin-toko">' + ik('content-copy') + 'Salin</button></div>' + (DI_GAS || API_TETAP ? '' : '<button class="btn penuh" data-a="undang" style="margin-top:12px">' + ik('account-outline') + 'Salin Link untuk HP Kasir</button>') : '<div class="rangka" style="min-height:44px"></div>';
  if (!i || !$('#a-info')) return; const st = (n, a, t) => '<div><span class="isi"><b class="tebal">' + n + '</b><br><span class="kecil redup">' + t + '</span></span><span class="lencana ' + (a ? 'h' : 'a') + '">' + (a ? 'Aktif' : 'Belum') + '</span></div>';
  $('#a-info').innerHTML = st('WhatsApp (Fonnte)', i.wa, 'FONNTE_TOKEN di Script Properties') + st('Foto produk AI (Gemini)', i.ai, 'GEMINI_API_KEY di Script Properties') + st('Ringkasan harian & backup', i.pemicu >= 2, 'Dibuat otomatis oleh setupQWarung') + '<div><a href="' + esc(i.spreadsheet) + '" target="_blank" rel="noopener">Buka spreadsheet database</a></div>';
}

/* ==================== WARUNG ONLINE (PELANGGAN) ==================== */
const K = { d: null, kj: {}, q: '', kat: '' };
/* Katalog & keranjang pelanggan dipisah per warung. */
const kunciT = k => k + (S.idToko ? '_' + S.idToko.slice(-12) : '');
async function tampilToko() {
  K.d = LS.g(kunciT('katalog'), null); K.kj = LS.g(kunciT('kjt'), {});
  document.body.classList.add('polos'); S.hal = '';
  $('#app-container').innerHTML = '<div class="toko"><header class="toko-atas"><div class="bar"><span class="avatar">' + ik('storefront-outline') + '</span><div class="isi"><b id="t-nama" style="font-size:18px" class="potong">Warung Online</b><div class="kecil" id="t-status">Pesan antar, bayar di tempat (COD)</div></div><button class="btn k t" style="color:inherit" data-a="ke-masuk">Masuk</button></div><div class="cari">' + ik('magnify') + '<input data-i="t-cari" placeholder="Cari beras, minyak, kopi, atau jajanan…" aria-label="Cari barang"></div></header><main class="toko-isi"><div class="chip-baris" id="t-chip"></div><div class="grid" id="t-grid"></div></main></div><button class="pesan-bar" id="t-bar" data-a="t-keranjang" hidden></button>';
  if (K.d) gambarToko(); else $('#t-grid').innerHTML = '<div class="rangka" style="height:230px"></div>'.repeat(6);
  try { K.d = await panggil('toko.katalog', {}); LS.s(kunciT('katalog'), K.d); if ($('#t-grid')) gambarToko(); } catch (e) { if (!K.d && $('#t-grid')) $('#t-grid').innerHTML = '<div style="grid-column:1/-1">' + kosong('wifi-off', esc(e.message), '<button class="btn" data-a="ke-toko">Coba Lagi</button>') + '</div>'; }
}
const hargaT = (p, q) => hargaLevel_(p, levelOtomatis_(p, q)), isiKjT = () => K.d.produk.filter(p => K.kj[p.id] > 0).map(p => ({ p, q: K.kj[p.id], h: hargaT(p, K.kj[p.id]) }));
function gambarToko() {
  const t = K.d.toko; $('#t-nama').textContent = t.nama || 'Warung Online'; $('#t-status').textContent = t.buka ? 'Buka • Pesan antar, bayar di tempat (COD)' : 'Sedang tutup';
  $('#t-chip').innerHTML = [''].concat([...new Set(K.d.produk.map(p => p.kategori))]).map(k => '<button class="chip ' + (k === K.kat ? 'aktif' : '') + '" data-a="t-kat" data-k="' + esc(k) + '">' + (esc(k) || 'Semua') + '</button>').join('');
  const q = K.q.toLowerCase(), d = K.d.produk.filter(p => (!K.kat || p.kategori === K.kat) && p.nama.toLowerCase().includes(q)).sort((a, b) => (b.sisa > 0) - (a.sisa > 0));
  $('#t-grid').innerHTML = d.length ? d.map(p => { const n = K.kj[p.id] || 0; return '<article class="prod" style="cursor:default">' + (p.sisa <= 0 ? '<span class="lencana a">Habis</span>' : '') + foto(p) + '<h3 class="nm">' + esc(p.nama) + '</h3><b class="teal num">' + rp(p.harga_eceran) + '</b>' + (p.harga_grosir && p.min_qty_grosir ? '<span class="kecil redup num">Beli ' + fAngka(p.min_qty_grosir) + '+: ' + rp(p.harga_grosir) + '</span>' : '') + (n ? '<div class="step" style="justify-content:space-between"><button data-a="t-qty" data-id="' + esc(p.id) + '" data-n="-1" aria-label="Kurangi ' + esc(p.nama) + '">' + ik('minus', 's') + '</button><b class="num">' + n + '</b><button data-a="t-qty" data-id="' + esc(p.id) + '" data-n="1" aria-label="Tambah ' + esc(p.nama) + '">' + ik('plus', 's') + '</button></div>' : '<button class="btn p" data-a="t-qty" data-id="' + esc(p.id) + '" data-n="1"' + (p.sisa <= 0 ? ' disabled' : '') + '>' + ik('plus', 's') + 'Tambah</button>') + '</article>'; }).join('') : '<div style="grid-column:1/-1">' + kosong('magnify', t.buka ? 'Barang tidak ditemukan.' : 'Warung Online sedang tutup. Silakan kembali lagi nanti.') + '</div>';
  const i = isiKjT(), b = $('#t-bar'); b.hidden = !i.length; b.innerHTML = ik('shopping-outline') + '<span class="isi num" style="text-align:left">' + jumlah(i, x => x.q) + ' barang • ' + rp(jumlah(i, x => x.q * x.h)) + ' • Pesan COD</span>' + ik('arrow-right');
}
function formPesan() {
  const i = isiKjT(), dt = LS.g('pemesan', {}), id = LS.g(kunciT('id_pesan'), null) || idBaru('ORD'); LS.s(kunciT('id_pesan'), id);
  formulir({ judul: 'Pesan COD', tombol: 'Kirim Pesanan', isi: '<div class="l lst">' + i.map(x => '<div><span class="isi">' + esc(x.p.nama) + '<br><span class="kecil redup num">' + x.q + ' × ' + rp(x.h) + '</span></span><b class="num">' + rp(x.q * x.h) + '</b></div>').join('') + '<div class="num"><b class="isi">Total, bayar saat barang tiba</b><b style="font-size:19px">' + rp(jumlah(i, x => x.q * x.h)) + '</b></div></div>' + baris('Nama', inp('nama', dt.nama, 'autocomplete="name"'), 'l') + baris('Nomor WhatsApp', inp('no_wa', dt.no_wa, 'type="tel" placeholder="08…" autocomplete="tel"'), 'l') + baris('Alamat Pengantaran', '<textarea class="inp" name="alamat" autocomplete="street-address">' + esc(dt.alamat) + '</textarea>', 'l') + baris('Catatan', inp('catatan', '', 'placeholder="mis. titip di pos satpam"'), 'l'),
    cek: x => x.nama.length < 2 ? ['nama', 'Nama wajib diisi.'] : !/^08\d{7,12}$/.test(normalWa_(x.no_wa)) ? ['no_wa', 'Nomor WhatsApp tidak valid.'] : x.alamat.length < 8 ? ['alamat', 'Tulis alamat lengkap.'] : null,
    simpan: async x => { const r = await panggil('toko.pesan', { ...x, id, items: i.map(y => ({ id: y.p.id, qty: y.q })) }); LS.s('pemesan', { nama: x.nama, no_wa: x.no_wa, alamat: x.alamat }); LS.s(kunciT('id_pesan'), null); K.kj = {}; LS.s(kunciT('kjt'), {}); gambarToko(); setTimeout(() => dialog({ judul: 'Pesanan Terkirim', isi: '<div class="berhasil"><div class="cek">' + ik('check') + '</div><h2>Terima kasih, ' + esc(x.nama) + '!</h2><p>Nomor pesanan<br><b class="num" style="font-size:20px">' + esc(r.id.replace('ORD-', '')) + '</b></p><p>Siapkan ' + rp(r.total) + ' saat barang tiba.</p>' + (K.d.toko.telepon ? '<button class="btn" data-a="wa-toko" data-id="' + esc(r.id) + '">' + ik('whatsapp') + 'Hubungi Warung</button>' : '') + '<button class="btn g" data-a="tutup">Selesai</button></div>' })); } });
}

/* ==================== SCAN BARCODE & SUARA ==================== */
function barcodeMasuk(k) {
  k = String(k).trim(); const p = T('Produk').find(x => x.aktif && x.barcode && x.barcode === k);
  if (p) { if (tambahKj(p.id)) { bunyi(); toast(p.nama + ' ditambahkan'); } return true; }
  toast('Barcode ' + k + ' belum terdaftar.', 'm'); return false;
}
const muatSkrip = u => new Promise((ok, no) => { const s = document.createElement('script'); s.src = u; s.onload = ok; s.onerror = () => no(new Error('Modul kamera gagal dimuat. Periksa internet.')); document.head.append(s); });
async function scanKamera(cb, terus) {
  let jalan = true, st, h5, akhir = '', wk = 0; const d = dialog({ judul: 'Scan Barcode', isi: '<div id="kamera"><video playsinline muted></video></div><p class="redup tengah" style="margin-top:12px">Arahkan kamera ke barcode.</p>', usai: () => { jalan = false; if (st) st.getTracks().forEach(t => t.stop()); if (h5) h5.stop().catch(() => { }); } });
  const dapat = k => { if (!jalan || (k === akhir && Date.now() - wk < 1500)) return; akhir = k; wk = Date.now(); cb(k); if (!terus) tutup(d); };
  try {
    if ('BarcodeDetector' in window) {
      st = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); if (!jalan) return st.getTracks().forEach(t => t.stop());
      const v = $('video', d); v.srcObject = st; await v.play(); const b = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'] });
      (async function cari() { if (!jalan) return; try { const r = await b.detect(v); if (r[0]) dapat(r[0].rawValue); } catch (e) { } setTimeout(cari, 120); })();
    } else { await muatSkrip('https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js'); if (!jalan) return; $('#kamera', d).innerHTML = ''; h5 = new Html5Qrcode('kamera'); await h5.start({ facingMode: 'environment' }, { fps: 12, qrbox: { width: 260, height: 140 } }, dapat, () => { }); }
  } catch (e) { tutup(d); toast(e.name === 'NotAllowedError' ? 'Izin kamera ditolak. Izinkan kamera di pengaturan browser.' : 'Kamera tidak bisa dibuka. ' + (e.message || ''), 'm'); }
}
/* Scanner USB/Bluetooth mengetik sangat cepat lalu Enter: tangkap di mana pun fokusnya. */
let ketik = '', tKetik = 0;
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && $('#cari-g')) { e.preventDefault(); $('#cari-g').focus(); $('#cari-g').select(); return; }
  if (e.key === 'Escape') { if ($('#lapisan').lastElementChild) tutup(); else if ($('.panel')) tutupPanel(); else document.body.classList.remove('kj-buka'); return; }
  if (e.key === 'Tab' && $('#lapisan').lastElementChild) { const f = $$('button:not(:disabled),input:not([type=hidden]),select,textarea,a[href],summary', $('#lapisan').lastElementChild).filter(x => x.offsetParent), a = f[0], z = f[f.length - 1]; if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); } else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); } return; }
  if (S.hal !== 'kasir' || $('#lapisan').children.length || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  const n = Date.now(); if (n - tKetik > 80) ketik = ''; tKetik = n;
  if (e.key === 'Enter' && ketik.length >= 6) { e.preventDefault(); barcodeMasuk(ketik); ketik = ''; } else if (e.key.length === 1) ketik += e.key;
});
const ANGKA = { setengah: .5, seperempat: .25, satu: 1, se: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10, sebelas: 11, selusin: 12, lusin: 12 };
/** "tambah gula dua kilo dan teh botol tiga" > [{id, qty}] */
function uraiSuara(s) {
  return s.toLowerCase().replace(/[.?!]/g, ' ').split(/,| dan | sama | terus | tambah /).map(b => {
    let q = 1; const w = b.split(/\s+/).filter(k => k && !/^(tambah|tambahkan|beli|minta|ambil|kilo|kilogram|kg|biji|buah|bungkus|botol?|pcs|liter|pak|sak|nya|yang)$/.test(k) || k === 'botol'), sisa = [];
    w.forEach((k, i) => { if (/^\d+([.,]\d+)?$/.test(k)) q = dariQty(k); else if (ANGKA[k] !== undefined) q = (w[i + 1] === 'belas' ? 10 : w[i + 1] === 'puluh' ? 0 : 0) + ANGKA[k] * (w[i + 1] === 'puluh' ? 10 : 1); else if (!/^(belas|puluh)$/.test(k)) sisa.push(k); });
    if (!sisa.length) return null; let bk = null, sk = 0;
    T('Produk').filter(p => p.aktif).forEach(p => { const n = p.nama.toLowerCase().split(/\s+/), c = sisa.filter(k => n.some(x => x === k || (k.length > 3 && x.startsWith(k)))).length / sisa.length - n.length / 1000; if (c > sk) { sk = c; bk = p; } });
    return bk && sk >= .45 ? { p: bk, q } : { teks: sisa.join(' ') };
  }).filter(Boolean);
}
function dengar() {
  const R = window.SpeechRecognition || window.webkitSpeechRecognition; if (!R) return toast('Browser ini belum mendukung input suara. Coba Chrome atau Safari terbaru.', 'm');
  const r = new R(); r.lang = 'id-ID'; r.interimResults = false; let ada = false;
  const d = dialog({ judul: 'Mendengarkan…', isi: '<div class="kosong">' + ik('microphone-outline') + '<p>Ucapkan, misalnya<br><b>"tambah gula dua kilo"</b></p></div>', usai: () => r.abort() });
  r.onresult = e => { ada = true; const s = e.results[0][0].transcript, h = uraiSuara(s); tutup(d); const ok = h.filter(x => x.p && tambahKj(x.p.id, x.q)), no = h.filter(x => !x.p); if (ok.length) toast(ok.map(x => fAngka(x.q) + ' ' + x.p.nama).join(', ') + ' ditambahkan'); if (no.length || !h.length) toast('Tidak ketemu: "' + (no.map(x => x.teks).join(', ') || s) + '"', 'm'); };
  r.onerror = e => { if (e.error === 'aborted') return; ada = true; tutup(d); toast(e.error === 'not-allowed' ? 'Izin mikrofon ditolak.' : 'Suara tidak terdengar, coba lagi.', 'm'); }; r.onend = () => { if (!ada && d.isConnected) tutup(d); }; r.start();
}

/* ==================== AKSI KLIK (delegasi tunggal) ==================== */
const AKSI = {
  tutup: () => tutup(), ke: e => { navigateTo(e.dataset.h); $$('#lapisan .tirai').forEach(t => tutup(t)); }, 'ke-toko': () => tampilToko(), 'ke-masuk': () => { const id = S.idToko; S.idToko = ''; if (perluSambung()) tampilSambung(id ? 'https:/' + '/script.google.com/macros/s/' + id + '/exec' : ''); else tampilMasuk(); },
  pasang: async () => { if (!pasang) return; pasang.prompt(); await pasang.userChoice; pasang = null; const b = $('#b-pasang'); if (b) b.hidden = true; },
  // Antrean milik warung lama tidak boleh terkirim ke warung lain.
  'ganti-warung': async () => { if (S.antre.length || S.gagal.length) return toast((S.antre.length + S.gagal.length) + ' data warung ini belum beres. Masuk dulu sampai tandanya Online.', 'm'); if (!await yakin('Ganti warung?', 'Perangkat ini dilepas dari ' + (LS.g('nama_warung', '') || 'warung sekarang') + '. Data di server tetap aman.', 'Ganti')) return; await IDB.kosong(); ['warung', 'nama_warung', 'nama_akhir', 'sesi', 'kj', 'hal'].forEach(k => LS.s(k, null)); S.kj = { items: [], diskon: null, catatan: '' }; tampilSambung(); },
  'warung-baru': () => dialog({ judul: 'Buat Warung Baru', isi: '<div class="tumpuk"><p>Data warung disimpan di akun Google Anda sendiri. Siapkan laptop dan akun Gmail, sekitar 10 menit.</p><ul class="catat">' + ['Buka template, lalu klik <b>Buat salinan</b>.', 'Di spreadsheet, klik menu <b>QWarung > 1. Siapkan aplikasi</b> dan beri izin. Bila muncul peringatan Google, klik <b>Lanjutan</b>, lalu <b>Buka QWarung</b>. Klik menu itu sekali lagi bila belum berjalan.', 'Catat username dan sandi yang muncul.', 'Klik menu <b>QWarung > 2. Cara membuat link warung</b> dan ikuti langkahnya.', 'Kembali ke sini, tempel link <b>/exec</b>, lalu tekan Sambungkan.'].map((x, i) => '<li><b class="lencana num">' + (i + 1) + '</b><span>' + x + '</span></li>').join('') + '</ul></div>', kaki: /^https:\/\/docs\.google\.com\//.test(window.QW_TEMPLATE || '') ? '<button class="btn p penuh" data-a="buka-template">Buka Template</button>' : '<p class="kecil redup">Template belum tersedia. Hubungi pembuat aplikasi.</p>' }),
  'buka-template': () => bukaTaut(window.QW_TEMPLATE), 'lihat-sandi': e => { const i = $('[name=sandi]'), t = i.type === 'password'; i.type = t ? 'text' : 'password'; e.innerHTML = ik(t ? 'eye-off-outline' : 'eye-outline'); e.setAttribute('aria-label', t ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'); },
  lainnya: () => { const bw = $$('.bawah [data-h]').map(b => b.dataset.h); dialog({ judul: 'Menu Lainnya', isi: '<div class="lst">' + menuBoleh().filter(m => !bw.includes(m[0])).map(m => '<button data-a="ke" data-h="' + m[0] + '"><span class="foto">' + ik(m[2]) + '</span><b class="tebal isi">' + m[1] + '</b>' + ik('chevron-right') + '</button>').join('') + '<button data-a="tema"><span class="foto c4">' + ik('weather-night') + '</span><b class="tebal isi">Ganti mode terang/gelap</b></button><button data-a="bantuan"><span class="foto c2">' + ik('lifebuoy') + '</span><b class="tebal isi">Bantuan</b></button><button data-a="akun"><span class="foto c1">' + ik('account-outline') + '</span><b class="tebal isi">Akun saya</b></button></div>' }); },
  tema: () => { const g = document.documentElement.dataset.theme !== 'dark'; document.documentElement.dataset.theme = g ? 'dark' : 'light'; LS.s('tema', g ? 'dark' : 'light'); $$('[data-a=tema][role=switch]').forEach(x => x.setAttribute('aria-checked', g)); },
  bantuan: () => dialog({ judul: 'Panduan Singkat', isi: '<ul class="catat">' + [['clock-outline', 'Buka shift dulu, isi uang kembalian di laci.'], ['barcode-scan', 'Scan barcode atau ketuk produk, lalu tekan Bayar.'], ['notebook-outline', 'Untuk utang pilih Kasbon dan nama pelanggannya.'], ['wifi-off', 'Tanpa sinyal tetap bisa jualan. Data terkirim sendiri saat online, jangan hapus data browser sebelum tanda di atas menjadi Online.'], ['wallet-outline', 'Selesai jualan, tekan Tutup Kasir di menu Keuangan dan hitung uang fisik.']].map(x => '<li>' + ik(x[0]) + '<span>' + x[1] + '</span></li>').join('') + '</ul>' }),
  akun: () => dialog({ judul: S.user.nama, isi: '<div class="lst"><div><span class="isi">Peran</span><b>' + PERAN[S.user.peran] + '</b></div><button data-a="sandi">' + ik('key-outline') + '<b class="tebal isi">Ganti kata sandi</b>' + ik('chevron-right') + '</button><button data-a="keluar" class="merah">' + ik('logout') + '<b class="tebal isi">Keluar</b></button></div>' }),
  sandi: () => formulir({ judul: 'Ganti Kata Sandi', isi: baris('Sandi Lama', '<input class="inp" type="password" name="lama" autocomplete="current-password">', 'l') + baris('Sandi Baru', '<input class="inp" type="password" name="baru" autocomplete="new-password">', 'l', 'Minimal 6 karakter'), cek: x => x.baru.length < 6 ? ['baru', 'Minimal 6 karakter.'] : null, simpan: async x => { const r = await panggil('sandi.ganti', x); S.token = r.token; LS.s('sesi', { token: r.token, user: S.user }); toast('Kata sandi diganti'); } }),
  keluar: async () => { const n = S.antre.length; if (await yakin('Keluar dari QWarung?', n ? n + ' data belum terkirim ke server. Data tetap tersimpan di perangkat ini dan terkirim saat Anda masuk lagi.' : 'Anda perlu masuk lagi untuk memakai kasir.', 'Keluar', true)) keluar(); },
  status: () => { dialog({ judul: 'Status Sinkron', isi: '<div class="lst"><div><span class="isi">Koneksi</span><b>' + (navigator.onLine && !S.putus ? 'Online' : 'Offline') + '</b></div><div><span class="isi">Menunggu dikirim</span><b class="num">' + S.antre.length + '</b></div><div><span class="isi">Sinkron terakhir</span><b>' + (S.terakhir ? new Date(S.terakhir).toLocaleTimeString('id-ID') : '-') + '</b></div></div>', kaki: '<button class="btn p" data-a="kirim-kini">' + ik('sync') + 'Sinkronkan Sekarang</button>' }); },
  'kirim-kini': () => { S.putus = false; tutup(); sinkron(); toast('Menyinkronkan…'); },
  notif: () => { if ($('.panel')) return tutupPanel(); const n = notifikasi(); panel('<h3>Notifikasi</h3>' + (n.length ? n.map(x => '<button class="baris" data-a="' + x[4] + '" data-h="' + x[5] + '" data-v="' + x[5] + '"><span class="foto ' + (x[1] === 'm' ? 'c3' : x[1] === 'k' ? 'c1' : '') + '">' + ik(x[0]) + '</span><span class="isi"><b class="tebal">' + esc(x[2]) + '</b><br><span class="kecil redup">' + esc(x[3]) + '</span></span></button>').join('') : kosong('check-circle-outline', 'Tidak ada yang perlu diperiksa.'))); },
  gagal: () => dialog({ judul: 'Data Ditolak Server', isi: '<p class="redup">Perbaiki penyebabnya lalu kirim ulang, atau buang bila tidak diperlukan.</p><div class="lst">' + S.gagal.map((g, i) => '<div><span class="isi"><b class="tebal">' + esc(g.aksi) + (g.p.id ? ' ' + esc(g.p.id) : '') + '</b><br><span class="kecil redup">' + fJam(g.waktu) + ' • ' + esc(g.pesan) + '</span></span><button class="btn k" data-a="gagal-ulang" data-n="' + i + '">Kirim Ulang</button><button class="ikon-btn b" data-a="gagal-buang" data-n="' + i + '" aria-label="Buang">' + ik('trash-can-outline') + '</button></div>').join('') + '</div>' }),
  'gagal-ulang': e => { const g = S.gagal.splice(+e.dataset.n, 1)[0]; delete g.pesan; S.antre.push(g); LS.s('gagal', S.gagal); LS.s('antre', S.antre); tutup(); mundur(0); putarUlang(); segarkan(); sinkron(); },
  'gagal-buang': async e => { const n = +e.dataset.n; if (await yakin('Buang data ini?', 'Data tidak akan pernah masuk ke pembukuan dan tidak bisa dikembalikan.', 'Buang', true)) { S.gagal.splice(n, 1); LS.s('gagal', S.gagal); $$('#lapisan .tirai').forEach(t => tutup(t)); segarkan(); } },
  'tbl-urut': e => { const s = S.tbl[e.dataset.t], k = +e.dataset.k; if (s.u === k) s.a *= -1; else { s.u = k; s.a = 1; } s.h = 1; gambarHal(); }, 'tbl-hal': e => { S.tbl[e.dataset.t].h = +e.dataset.h; gambarHal(); },
  // Kasir
  'kj-tambah': e => { e.closest('#toast') || tambahKj(e.dataset.id); }, 'kj-kurang': e => { const i = S.kj.items.find(x => x.id_produk === e.dataset.id); if (i) setQty(e.dataset.id, i.qty - 1); }, 'kj-hapus': e => setQty(e.dataset.id, 0), 'kj-buka': () => document.body.classList.add('kj-buka'), 'kj-tutup': () => document.body.classList.remove('kj-buka'),
  'kj-kosong': async () => { if (S.kj.items.length < 3 || await yakin('Kosongkan keranjang?', S.kj.items.length + ' barang akan dihapus dari keranjang.', 'Kosongkan', true)) { S.kj = { items: [], diskon: null, catatan: '' }; simpanKj(); gambarKj(); gambarGrid(); } },
  'kj-catat': () => formulir({ judul: 'Catatan Transaksi', isi: baris('Catatan', '<textarea class="inp" name="c" maxlength="200" autofocus>' + esc(S.kj.catatan) + '</textarea>', 'l'), simpan: x => { S.kj.catatan = x.c; simpanKj(); gambarKj(); } }),
  'kj-diskon': () => { const a = diskonAktif(), d = formulir({ judul: 'Diskon Transaksi', isi: (a.length ? '<div class="l lst">' + a.map(x => '<button type="button" data-ds="' + esc(x.id) + '">' + ik('tag-outline') + '<span class="isi"><b class="tebal">' + esc(x.nama) + '</b><br><span class="kecil redup">' + (x.jenis === 'persen' ? fAngka(x.nilai) + '%' : rp(x.nilai)) + (x.min_belanja ? ', min. ' + rp(x.min_belanja) : '') + '</span></span>' + ik('chevron-right') + '</button>').join('') + '</div>' : '') + baris('Jenis', pilih('jenis', [['nominal', 'Nominal (Rp)'], ['persen', 'Persen (%)']], (S.kj.diskon || {}).jenis)) + baris('Nilai', uang('nilai', (S.kj.diskon || {}).nilai)), tombol: 'Terapkan', cek: x => x.jenis === 'persen' && x.nilai > 100 ? ['nilai', 'Maksimal 100%.'] : null, simpan: x => { S.kj.diskon = x.nilai ? { jenis: x.jenis, nilai: x.nilai, nama: '' } : null; simpanKj(); gambarKj(); } }); $$('[data-ds]', d).forEach(b => b.onclick = () => { const x = ambil('Diskon', b.dataset.ds), sub = hitungKj().h.subtotal; if (x.min_belanja > sub) return toast('Minimal belanja ' + rp(x.min_belanja) + '.', 'm'); S.kj.diskon = { jenis: x.jenis, nilai: x.nilai, nama: x.nama, min_belanja: x.min_belanja }; simpanKj(); gambarKj(); tutup(d); }); },
  'kj-rinci': e => { const i = S.kj.items.find(x => x.id_produk === e.dataset.id), p = ambil('Produk', i.id_produk); formulir({ judul: p.nama, isi: baris('Jumlah (' + esc(p.satuan) + ')', inp('qty', String(i.qty).replace('.', ','), 'inputmode="decimal"')) + baris('Level Harga', pilih('level', [['', 'Ikuti pengaturan'], ['eceran', 'Eceran ' + rp(p.harga_eceran)], ...(p.harga_grosir ? [['grosir', 'Grosir ' + rp(p.harga_grosir)]] : [])], i.level || '')) + baris('Diskon', uang('dn', i.diskon_item)) + baris('Jenis Diskon', pilih('dj', [['nominal', 'Rupiah (total baris)'], ['persen', 'Persen']])) + baris('Catatan Item', inp('catatan', i.catatan, 'maxlength="120"'), 'l'), cek: x => x.dj === 'persen' && x.dn > 100 ? ['dn', 'Maksimal 100%.'] : null, simpan: x => { i.level = x.level; i.catatan = x.catatan; const q = dariQty(x.qty), h = hargaLevel_(p, levelBaris({ ...i, qty: q }, p)); i.diskon_item = x.dj === 'persen' ? bulat_(q * h * x.dn / 100) : x.dn; setQty(p.id, q); } }); },
  level: e => { S.level = e.dataset.v; S.kj.items.forEach(i => i.level = ''); simpanKj(); gambarKj(); }, kat: e => { S.kat = e.dataset.k; S.nGrid = 60; $$('#k-chip .chip').forEach(c => c.classList.toggle('aktif', c === e)); gambarGrid(); }, 'grid-lagi': () => { S.nGrid += 60; gambarGrid(); },
  tampil: e => { S.tampil = S.tampil === 'grid' ? 'daftar' : 'grid'; LS.s('tampil', S.tampil); e.innerHTML = ik(S.tampil === 'grid' ? 'view-list-outline' : 'view-grid-outline'); gambarGrid(); }, bayar: bukaBayar, kamera: () => scanKamera(barcodeMasuk, true), suara: dengar,
  cetak: e => cetakStruk(e.dataset.id), 'wa-struk': e => { const t = ambil('Transaksi', e.dataset.id); bukaTaut(waUrl((ambil('Pelanggan', t.id_pelanggan) || {}).no_wa, teksStruk(t))); }, kertas: e => { S.kertas = e.dataset.v; $$('button', e.parentNode).forEach(b => b.classList.toggle('aktif', b === e)); $('#pra-struk').innerHTML = htmlStruk(ambil('Transaksi', e.dataset.id), S.kertas); }, trx: e => rinciTrx(e.dataset.id),
  // Produk & stok
  'produk-baru': () => formProduk(null), 'produk-ubah': e => formProduk(ambil('Produk', e.dataset.id)), 'produk-aktif': e => { const a = e.getAttribute('aria-checked') !== 'true'; e.setAttribute('aria-checked', a); jalankan('produk.aktif', { id: e.dataset.id, aktif: a }); }, 'produk-hapus': async e => { const p = ambil('Produk', e.dataset.id); if (await yakin('Hapus ' + p.nama + '?', 'Produk dihapus permanen. Riwayat transaksi lama tetap ada. Bila hanya berhenti dijual, cukup matikan sakelar Aktif.', 'Hapus', true) && jalankan('produk.hapus', { id: p.id })) toast('Produk dihapus'); },
  'stok-ubah': e => formStok(e.dataset.id), 'stok-riwayat': e => { const p = ambil('Produk', e.dataset.id); dialog({ judul: 'Riwayat ' + p.nama, lebar: 1, isi: tabelLog('rw', T('Stok_Log').filter(l => l.id_produk === p.id).sort((a, b) => a.tanggal < b.tanggal ? 1 : -1).slice(0, 8)) }); }, 'saring-stok': e => { Object.assign(saringP('stok'), { q: '', kat: '', rak: '', st: e.dataset.v }); if (S.tbl.stok) S.tbl.stok.h = 1; S.kotor.add('stok'); navigateTo('stok'); setTimeout(() => $('#s-tabel').scrollIntoView({ block: 'center' }), 30); },
  impor: () => { const kol = ['barcode', 'nama', 'kategori', 'satuan', 'harga_modal', 'harga_eceran', 'harga_grosir', 'min_qty_grosir', 'stok', 'stok_min', 'lokasi_gudang', 'tgl_kedaluwarsa']; let br = []; const d = dialog({ judul: 'Impor Produk', isi: '<div class="tumpuk"><p>Produk dicocokkan lewat barcode, lalu nama. Produk yang sudah ada diperbarui harganya, <b>stoknya tidak diubah</b>.</p><button class="btn" id="im-t">' + ik('download') + 'Unduh Contoh Berkas</button><input class="inp" type="file" id="im-f" accept=".xlsx,.csv" aria-label="Berkas impor"><div id="im-h"></div></div>', kaki: '<button class="btn" data-a="tutup">Batal</button><button class="btn p" id="im-ok" disabled>Impor</button>' });
    $('#im-t', d).onclick = () => unduh(xlsx([['Produk', kol.map(k => [k]), [['8991234567890', 'Contoh Gula 1kg', 'Sembako', 'kg', 15500, 17500, 16800, 10, 20, 5, 'Rak A1', '2027-12-31']]]]), 'Contoh Impor Produk.xlsx');
    $('#im-f', d).onchange = async e => { try { const t = await bacaTabel(e.target.files[0]), h = t[0].map(x => String(x).trim().toLowerCase().replace(/\s+/g, '_')); if (!h.includes('nama') || !h.includes('harga_eceran')) throw new Error('Kolom "nama" dan "harga_eceran" wajib ada di baris pertama.'); let sl = 0; br = t.slice(1).map(r => { const o = { id: 'P-I' + acak(8) }; h.forEach((k, i) => { if (kol.includes(k)) o[k] = String(r[i] === undefined ? '' : r[i]).trim(); }); if (/^\d{5}(\.\d+)?$/.test(o.tgl_kedaluwarsa || '')) o.tgl_kedaluwarsa = new Date((+o.tgl_kedaluwarsa - 25569) * 864e5).toISOString().slice(0, 10); ['harga_modal', 'harga_eceran', 'harga_grosir', 'min_qty_grosir', 'stok', 'stok_min'].forEach(k => { const s = o[k] || ''; if (s === '') { delete o[k]; return; } o[k] = /^\d+(\.\d{1,2})?$/.test(s) ? +s : Number(s.replace(/[^0-9,-]/g, '').replace(',', '.')); }); return o; }).filter(o => { const ok = o.nama && o.harga_eceran > 0 && !(o.harga_modal < 0) && !(o.stok < 0); if (!ok) sl++; return ok; }); $('#im-h', d).innerHTML = '<p class="kembali ' + (br.length ? '' : 'm') + '">' + br.length + ' baris siap diimpor' + (sl ? ', ' + sl + ' dilewati (nama/harga kosong)' : '') + '</p>'; $('#im-ok', d).disabled = !br.length; } catch (x) { $('#im-h', d).innerHTML = '<p class="kembali m">' + esc(x.message) + '</p>'; } };
    $('#im-ok', d).onclick = () => { for (let i = 0; i < br.length; i += 400) if (!jalankan('produk.impor', { baris: br.slice(i, i + 400) })) return; tutup(d); toast(br.length + ' produk diimpor'); }; },
  'ekspor-produk': () => { const k = ['barcode', 'nama', 'kategori', 'satuan', 'harga_modal', 'harga_eceran', 'harga_grosir', 'min_qty_grosir', 'stok', 'stok_min', 'lokasi_gudang', 'tgl_kedaluwarsa']; unduh(xlsx([['Produk', k.map(x => [x]), terapkanSaring(saringP('produk'), true).map(p => k.map(x => p[x]))]]), 'Produk QWarung ' + hariIni() + '.xlsx'); },
  // Pelanggan, piutang, keuangan
  'plg-baru': e => formPelanggan(null, e.dataset.bayar ? id => { S.kj.id_pelanggan = id; const t = $('#lapisan .tirai'); if (t && t._gambar) t._gambar(); } : null), 'plg-ubah': e => formPelanggan(ambil('Pelanggan', e.dataset.id)), 'plg-rinci': e => ambil('Pelanggan', e.dataset.id) && rinciPelanggan(e.dataset.id), 'plg-hapus': async e => { const c = ambil('Pelanggan', e.dataset.id); if (await yakin('Hapus ' + c.nama + '?', 'Data pelanggan dihapus permanen.', 'Hapus', true) && jalankan('pelanggan.hapus', { id: c.id })) toast('Pelanggan dihapus'); },
  'ke-piutang': e => { S.cariU = e.dataset.n; S.saring.utang = 'berjalan'; S.kotor.add('piutang'); tutup(); navigateTo('piutang'); $('#u-cari').value = e.dataset.n; }, 'utang-saring': e => { S.saring.utang = e.dataset.v; if (S.tbl.utang) S.tbl.utang.h = 1; gambarHal(); }, 'utang-bayar': e => formBayarUtang(e.dataset.id),
  'wa-tagih': async e => { const c = ambil('Pelanggan', e.dataset.id); if (!c || !c.no_wa) return toast('Pelanggan belum punya nomor WhatsApp.', 'm'); if (S.siap.wa) { if (await yakin('Kirim pengingat?', 'WhatsApp pengingat kasbon ' + rp(c.total_piutang) + ' dikirim ke ' + c.nama + ' (' + c.no_wa + ').', 'Kirim')) try { await panggil('wa.kirim', { id_pelanggan: c.id }); toast('Pengingat terkirim'); } catch (x) { toast(x.message, 'm'); } } else bukaTaut(waUrl(c.no_wa, 'Halo ' + c.nama + ', kami dari ' + (atur('nama_toko') || 'warung') + ' mengingatkan sisa kasbon sebesar ' + rp(c.total_piutang) + '. Terima kasih.')); },
  'shift-buka': formBukaShift, 'shift-tutup': e => formTutupShift(e.dataset.id), mutasi: formMutasi,
  // Pesanan
  order: e => { if (jalankan('pesanan.status', { id: e.dataset.id, status: e.dataset.v })) toast('Pesanan ' + e.dataset.v); }, 'order-batal': async e => { const o = ambil('Pesanan_Online', e.dataset.id); if (await yakin('Batalkan pesanan ' + o.nama + '?', o.status === 'baru' ? 'Pesanan ini belum memotong stok.' : 'Barang akan dikembalikan ke stok.', 'Batalkan Pesanan', true)) jalankan('pesanan.status', { id: o.id, status: 'batal' }); }, 'wa-order': e => { const o = ambil('Pesanan_Online', e.dataset.id); bukaTaut(waUrl(o.no_wa, 'Halo ' + o.nama + ', pesanan ' + o.id.replace('ORD-', '') + ' (' + rp(o.total) + ') dari ' + atur('nama_toko') + ' sedang kami siapkan.')); },
  'bagi-toko': async () => { if (DI_GAS && !S.info && adalah('admin')) S.info = await panggil('sistem.info', {}).catch(() => null); if (DI_GAS && !S.info) return toast('Tautan toko ada di menu Pengaturan milik pemilik.', 'm'); AKSI['salin-toko'](); },
  undang: async () => { const u = location.origin + location.pathname + '#warung=' + idWarung(); try { await navigator.clipboard.writeText(u); toast('Link untuk HP kasir disalin'); } catch (e) { dialog({ judul: 'Link untuk HP Kasir', isi: '<input class="inp" readonly value="' + esc(u) + '">' }); } },
  'salin-toko': async () => { const u = urlToko(); try { await navigator.clipboard.writeText(u); toast('Tautan toko disalin'); } catch (e) { dialog({ judul: 'Tautan Warung Online', isi: '<input class="inp" readonly value="' + esc(u) + '" onfocus="this.select()" autofocus>' }); } },
  // Laporan & lainnya
  'lap-tab': e => { L.tab = e.dataset.v; $('#l-isi').innerHTML = ''; gambarHal(); }, 'lap-data': e => { L.data = e.dataset.v; gambarHal(); }, 'lap-mode': e => { L.mode = e.dataset.v; gambarHal(); }, 'lap-xlsx': () => S.muatLama ? toast('Tunggu data lama selesai dimuat.', 'm') : unduh(xlsx(lembarLap()), namaLap('xlsx')), 'lap-pdf': () => { if (S.muatLama) return toast('Tunggu data lama selesai dimuat.', 'm'); const a = lapR(); unduh(pdf((atur('nama_toko') || 'QWarung') + ' - Laporan', fTgl(L.dari) + ' sampai ' + fTgl(L.sampai) + (adalah('admin') ? '   |   Penjualan ' + rp(a.omzet) + '   |   Laba kotor ' + rp(a.laba) + '   |   ' + a.n + ' transaksi' : ''), L.tab === 'data' ? lembarLap() : lembarLap().filter(l => ['Penjualan', 'Laba per Produk'].includes(l[0]))), namaLap('pdf')); },
  'retur-baru': pilihTrxRetur, 'retur-dari': e => formRetur(e.dataset.id), 'diskon-ubah': e => formDiskon(e.dataset.id), 'diskon-hapus': async e => { const d = ambil('Diskon', e.dataset.id); if (await yakin('Hapus diskon?', d.nama + ' tidak akan muncul lagi di kasir.', 'Hapus', true)) jalankan('diskon.hapus', { id: d.id }); }, 'user-ubah': e => formUser(e.dataset.id),
  qris: () => { const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*'; i.onchange = async () => { toast('Mengunggah QRIS…'); try { const r = await panggil('foto.unggah', { data: await kecilkan(i.files[0], 900), nama: 'QRIS.jpg' }); $('[name=qris_url]').value = r.url; $('#a-qris').innerHTML = '<img src="' + esc(r.url) + '" alt="QRIS" style="height:64px;border-radius:8px">'; toast('Siap. Tekan Simpan Pengaturan.'); } catch (x) { toast(x.message, 'm'); } }; i.click(); },
  'segarkan-db': async e => { e.disabled = true; try { await panggil('sistem.segarkan', {}); await sinkron(); toast('Data dimuat ulang'); } catch (x) { toast(x.message, 'm'); } e.disabled = false; }, 'hapus-contoh': async () => { if (await yakin('Hapus produk contoh?', 'Semua produk bawaan (contoh) dihapus permanen. Produk buatan Anda aman.', 'Hapus', true) && jalankan('produk.hapus_contoh', {})) toast('Produk contoh dihapus'); },
  'mg-pindai': e => migrasi(e, 'migrasi.pindai'), 'mg-jalan': async e => { if (await yakin('Jalankan migrasi?', 'Data dari spreadsheet lama disalin ke QWarung. Aman diulang, tidak menggandakan data.', 'Jalankan')) migrasi(e, 'migrasi.jalankan'); },
  // Toko
  't-kat': e => { K.kat = e.dataset.k; gambarToko(); }, 't-qty': e => { const p = K.d.produk.find(x => x.id === e.dataset.id), n = (K.kj[p.id] || 0) + Number(e.dataset.n); if (n > p.sisa) return toast('Stok tersisa ' + Math.floor(p.sisa) + '.', 'm'); if (n > 0) K.kj[p.id] = n; else delete K.kj[p.id]; LS.s(kunciT('kjt'), K.kj); gambarToko(); }, 't-keranjang': formPesan, 'wa-toko': e => bukaTaut(waUrl(K.d.toko.telepon, 'Halo, saya baru memesan di Warung Online dengan nomor ' + e.dataset.id.replace('ORD-', '') + '.'))
};
async function migrasi(e, a) {
  e.disabled = true; const h = $('#mg-hasil'); h.innerHTML = '<div class="rangka"></div>';
  try { const r = await panggil(a, { sumber: $('#mg-src').value }, 330000); h.innerHTML = '<div class="lst">' + r.hasil.map(x => '<div class="kecil"><b class="isi">' + esc(x.tabel) + '</b>' + (x.ditemukan ? '<span class="num">' + x.baru + ' baru • ' + x.diperbarui + ' diperbarui • ' + x.dilewati + ' dilewati</span>' : '<span class="redup">sheet tidak ada</span>') + '</div>').join('') + '</div>'; if (r.pindai) $('#mg-jalan').disabled = false; else { toast('Migrasi selesai'); $('#mg-jalan').disabled = true; sinkron(); } } catch (x) { h.innerHTML = '<p class="kembali m">' + esc(x.message) + '</p>'; }
  if (a === 'migrasi.pindai') e.disabled = false;
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-a]'); if (!t) { if (!e.target.closest('.panel,.cari')) tutupPanel(); return; } if (t.disabled) return;
  if (t.tagName === 'BUTTON' && t.form && t.type !== 'submit' || t.closest('form') && t.tagName === 'BUTTON') e.preventDefault();
  const f = AKSI[t.dataset.a]; if (f) f(t);
});
/* ==================== INPUT ==================== */
const MASUKAN = {
  'k-cari': tunda(e => { S.cariK = e.value; S.nGrid = 60; gambarGrid(); }, 90), saring: tunda(e => { const h = e.closest('[data-saring]').dataset.saring; saringP(h)[e.dataset.k] = e.value; if (S.tbl[h]) S.tbl[h].h = 1; gambarHal(); }, 120), 'plg-cari': tunda(e => { S.cariC = e.value; gambarHal(); }, 90), 'utang-cari': tunda(e => { S.cariU = e.value; gambarHal(); }, 90),
  lap: tunda(e => { aturRentang(e.dataset.k, e.value); const s = S.tbl['lap-' + L.data]; if (s) s.h = 1; gambarHal(); }, 120), 't-cari': tunda(e => { K.q = e.value; if (K.d) gambarToko(); }, 90), printer: e => { S.printer = e.value; LS.s('printer', e.value); }
};
document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.uang !== undefined) { const n = dariUang(t.value); t.value = t.value === '' ? '' : fAngka(n); }
  if (t.dataset.i && MASUKAN[t.dataset.i]) MASUKAN[t.dataset.i](t);
  if (t.id === 'cari-g') cariGlobal(t.value);
});
document.addEventListener('change', e => { if (e.target.dataset.qty) setQty(e.target.dataset.qty, dariQty(e.target.value)); });
document.addEventListener('keydown', e => { if (e.target.id === 'k-cari' && e.key === 'Enter') { const v = e.target.value.trim(); if (!v) return; const d = saringProduk(v, ''); if (/^\d{6,}$/.test(v) ? barcodeMasuk(v) : d.length === 1 && tambahKj(d[0].id)) { e.target.value = ''; S.cariK = ''; gambarGrid(); } } else if (e.target.dataset && e.target.dataset.qty && e.key === 'Enter') e.target.blur(); else if (e.target.id === 'cari-g' && (e.key === 'Enter' || e.key === 'ArrowDown')) { const b = $('.panel .baris'); if (b) { e.preventDefault(); e.key === 'Enter' ? b.click() : b.focus(); } } });
const cariGlobal = tunda(q => {
  q = q.trim().toLowerCase(); if (!q) return tutupPanel(); const h = [], br = (a, id, i, j, s, x) => '<button class="baris" data-a="' + a + '" data-id="' + esc(id) + '" data-h="' + esc(id) + '"><span class="foto">' + ik(i) + '</span><span class="isi potong"><b class="tebal">' + esc(j) + '</b><br><span class="kecil redup">' + esc(s) + '</span></span>' + (x || '') + '</button>';
  menuBoleh().filter(m => m[1].toLowerCase().includes(q)).slice(0, 3).forEach(m => h.push(br('ke', m[0], m[2], m[1], 'Buka menu')));
  saringProduk(q, '').slice(0, 6).forEach(p => h.push(br(adalah('gudang') ? 'stok-ubah' : 'kj-tambah', p.id, 'archive-outline', p.nama, 'Stok ' + fAngka(p.stok) + (adalah('gudang') ? '' : ' • ketuk untuk masuk keranjang'), '<b class="num">' + rp(p.harga_eceran) + '</b>')));
  T('Pelanggan').filter(c => (c.nama + c.no_wa).toLowerCase().includes(q)).slice(0, 4).forEach(c => h.push(br('plg-rinci', c.id, 'account-outline', c.nama, c.no_wa || 'Pelanggan'))); T('Transaksi').filter(t => t.id.toLowerCase().includes(q)).slice(0, 4).forEach(t => h.push(br('trx', t.id, 'receipt-text-outline', t.id.replace('TRX-', ''), fJam(t.tanggal), '<b class="num">' + rp(t.total) + '</b>')));
  panel(h.join('') || kosong('magnify', 'Tidak ditemukan.'));
}, 100);

/* ==================== MULAI ==================== */
(async function () {
  document.documentElement.dataset.theme = LS.g('tema', 'light');
  const hash = await (DI_GAS ? new Promise(ok => { setTimeout(() => ok(''), 700); try { google.script.url.getLocation(l => ok(l.hash || '')); } catch (e) { ok(''); } }) : location.hash.slice(1));
  const [tuju, idT] = String(hash).replace('#', '').split('='), idL = DI_GAS || API_TETAP ? '' : ID_WARUNG(idT);
  if (tuju === 'toko' && (DI_GAS || API_TETAP || idL || !perluSambung())) { S.idToko = idL; return tampilToko(); }
  // Link undangan perangkat kasir: hanya mengisi kolom, tetap minta konfirmasi, tidak pernah menimpa sambungan lama.
  if (tuju === 'warung' && idL && perluSambung()) { history.replaceState(null, '', location.pathname); return tampilSambung('https:/' + '/script.google.com/macros/s/' + idL + '/exec'); }
  const s = LS.g('sesi', null); if (!s) return tampilMasuk();
  S.user = s.user; S.token = s.token;
  // Tampilkan data tersimpan lebih dulu, baru tanya server apa yang berubah.
  const d = await IDB.semua(); S.ver = d._ver || {}; delete d._ver;
  for (const n in d) S.db[n] = new Map(d[n].map(o => [o.id, o]));
  if (!S.db.Produk || !S.db.Pengaturan) { S.ver = {}; S.db = {}; $('#app-container').innerHTML = '<div class="masuk"><div class="tumpuk tengah">' + MEREK + '<p>Memuat data warung…</p></div></div>'; await sinkron(); if (!S.user) return; if (!S.db.Produk) return tampilMasuk('Tidak bisa terhubung ke server. Periksa internet lalu masuk lagi.'); return tampilApp(); }
  putarUlang(); tampilApp(); sinkron();
})();
if (!DI_GAS) addEventListener('hashchange', () => { if (/^#(toko|warung)\b/.test(location.hash)) location.reload(); });
