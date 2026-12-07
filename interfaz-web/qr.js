/* Generador de códigos QR mínimo (modo byte, corrección M, versiones 1 a 6).
 * Basado en el algoritmo de referencia de Project Nayuki. Sirve para enlaces de hasta 106 bytes.
 * Uso: qrSvg('https://...', 4) -> texto SVG.
 */
'use strict';

const QR = (() => {
  const ECC_POR_BLOQUE = [null, 10, 16, 26, 18, 24, 16];   // nivel M
  const BLOQUES = [null, 1, 1, 1, 2, 2, 4];
  const FORMATO_M = 0;

  function modulosCrudos(v) {
    let r = (16 * v + 128) * v + 64;
    if (v >= 2) {
      const n = Math.floor(v / 7) + 2;
      r -= (25 * n - 10) * n - 55;
    }
    return r;
  }
  const palabrasDatos = (v) => Math.floor(modulosCrudos(v) / 8) - ECC_POR_BLOQUE[v] * BLOQUES[v];

  function mul(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xff;
  }

  function divisor(grado) {
    const r = new Array(grado).fill(0);
    r[grado - 1] = 1;
    let raiz = 1;
    for (let i = 0; i < grado; i++) {
      for (let j = 0; j < r.length; j++) {
        r[j] = mul(r[j], raiz);
        if (j + 1 < r.length) r[j] ^= r[j + 1];
      }
      raiz = mul(raiz, 0x02);
    }
    return r;
  }

  function resto(datos, div) {
    const r = new Array(div.length).fill(0);
    for (const b of datos) {
      const f = b ^ r.shift();
      r.push(0);
      div.forEach((c, i) => { r[i] ^= mul(c, f); });
    }
    return r;
  }

  function posicionesAlineacion(v) {
    if (v === 1) return [];
    const n = Math.floor(v / 7) + 2;
    const paso = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
    const r = [6];
    for (let p = v * 4 + 17 - 7; r.length < n; p -= paso) r.splice(1, 0, p);
    return r;
  }

  function codificar(texto) {
    const bytes = Array.from(new TextEncoder().encode(texto));
    let v = 1;
    while (v <= 6 && 4 + 8 + bytes.length * 8 > palabrasDatos(v) * 8) v++;
    if (v > 6) throw new Error('Texto demasiado largo para el QR');
    const tam = v * 4 + 17;

    // ---- bits de datos
    const bits = [];
    const poner = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    poner(0b0100, 4);
    poner(bytes.length, 8);
    bytes.forEach((b) => poner(b, 8));
    const capacidad = palabrasDatos(v) * 8;
    poner(0, Math.min(4, capacidad - bits.length));
    poner(0, (8 - bits.length % 8) % 8);
    for (let relleno = 0xec; bits.length < capacidad; relleno ^= 0xec ^ 0x11) poner(relleno, 8);
    const datos = [];
    for (let i = 0; i < bits.length; i += 8) datos.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

    // ---- bloques con corrección de errores, intercalados
    const nBloques = BLOQUES[v], eccLen = ECC_POR_BLOQUE[v];
    const crudas = Math.floor(modulosCrudos(v) / 8);
    const cortos = nBloques - crudas % nBloques;
    const largoCorto = Math.floor(crudas / nBloques);
    const div = divisor(eccLen);
    const bloques = [];
    for (let i = 0, k = 0; i < nBloques; i++) {
      const d = datos.slice(k, k + largoCorto - eccLen + (i < cortos ? 0 : 1));
      k += d.length;
      const ecc = resto(d, div);
      if (i < cortos) d.push(0);
      bloques.push(d.concat(ecc));
    }
    const final = [];
    for (let i = 0; i < bloques[0].length; i++) {
      bloques.forEach((b, j) => {
        if (i !== largoCorto - eccLen || j >= cortos) final.push(b[i]);
      });
    }

    // ---- matriz
    const m = Array.from({ length: tam }, () => new Array(tam).fill(false));
    const fija = Array.from({ length: tam }, () => new Array(tam).fill(false));
    const fijar = (x, y, osc) => { m[y][x] = osc; fija[y][x] = true; };

    for (let i = 0; i < tam; i++) { fijar(6, i, i % 2 === 0); fijar(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [tam - 4, 3], [3, tam - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
        if (x >= 0 && x < tam && y >= 0 && y < tam) fijar(x, y, d !== 2 && d !== 4);
      }
    }
    const al = posicionesAlineacion(v);
    al.forEach((ax, i) => al.forEach((ay, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) fijar(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));

    const dibujarFormato = (mascara) => {
      const d = (FORMATO_M << 3) | mascara;
      let r = d;
      for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
      const b = ((d << 10) | r) ^ 0x5412;
      const bit = (i) => ((b >>> i) & 1) !== 0;
      for (let i = 0; i <= 5; i++) fijar(8, i, bit(i));
      fijar(8, 7, bit(6)); fijar(8, 8, bit(7)); fijar(7, 8, bit(8));
      for (let i = 9; i < 15; i++) fijar(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) fijar(tam - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) fijar(8, tam - 15 + i, bit(i));
      fijar(8, tam - 8, true);
    };
    dibujarFormato(0);   // reserva las zonas de formato antes de ubicar los datos

    let i = 0;
    for (let der = tam - 1; der >= 1; der -= 2) {
      if (der === 6) der = 5;
      for (let vert = 0; vert < tam; vert++) for (let j = 0; j < 2; j++) {
        const x = der - j;
        const subiendo = ((der + 1) & 2) === 0;
        const y = subiendo ? tam - 1 - vert : vert;
        if (!fija[y][x] && i < final.length * 8) {
          m[y][x] = ((final[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
          i++;
        }
      }
    }

    const MASCARAS = [
      (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
      (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
      (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
    ];
    const aplicar = (k) => {
      for (let y = 0; y < tam; y++) for (let x = 0; x < tam; x++) if (!fija[y][x] && MASCARAS[k](x, y)) m[y][x] = !m[y][x];
    };
    const penalizacion = () => {
      let p = 0;
      for (let a = 0; a < tam; a++) {
        let cf = 1, cc = 1;
        for (let b = 1; b < tam; b++) {
          if (m[a][b] === m[a][b - 1]) { cf++; if (cf === 5) p += 3; else if (cf > 5) p++; } else cf = 1;
          if (m[b][a] === m[b - 1][a]) { cc++; if (cc === 5) p += 3; else if (cc > 5) p++; } else cc = 1;
        }
      }
      for (let y = 0; y < tam - 1; y++) for (let x = 0; x < tam - 1; x++) {
        const c = m[y][x];
        if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3;
      }
      const oscuros = m.flat().filter(Boolean).length;
      p += Math.floor(Math.abs(oscuros * 20 - tam * tam * 10) / (tam * tam)) * 10;
      return p;
    };

    let mejor = 0, menor = Infinity;
    for (let k = 0; k < 8; k++) {
      aplicar(k); dibujarFormato(k);
      const p = penalizacion();
      if (p < menor) { menor = p; mejor = k; }
      aplicar(k);   // deshace (XOR)
    }
    aplicar(mejor); dibujarFormato(mejor);
    return m;
  }

  function svg(texto, borde = 4) {
    const m = codificar(texto);
    const n = m.length + borde * 2;
    let d = '';
    m.forEach((fila, y) => fila.forEach((c, x) => { if (c) d += `M${x + borde},${y + borde}h1v1h-1z`; }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">` +
      `<rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  return { codificar, svg, _divisor: divisor, _mul: mul };
})();
