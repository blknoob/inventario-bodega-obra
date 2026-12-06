// ─────────────────────────────────────────────────────────────────────────────
// Materiales — capa de datos (Tramo 2)
// ─────────────────────────────────────────────────────────────────────────────

import {
  collection,
  doc,
  deleteDoc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  limit,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/12.18.0/firebase-firestore.js";
import { ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/12.18.0/firebase-storage.js";
import { db, storage } from "./firebase-config.js";
import { usuarioActual } from "./auth.js";
import { MODO_DEMO, MATERIALES_DEMO, MOVIMIENTOS_DEMO, bloquearEnDemo } from "./demo.js";
import { OBRAS, etiquetaObra } from "./obra.js";
import { comprimirImagen } from "./imagenes.js";

const materialesRef = collection(db, "materiales");
const movimientosRef = collection(db, "movimientos_materiales");
const contadorMaterialesDoc = doc(db, "contadores", "materiales");

export const CATEGORIAS = [
  { valor: "consumible", etiqueta: "Consumible" },
  { valor: "epp", etiqueta: "EPP" },
  { valor: "herramienta", etiqueta: "Herramienta" },
  { valor: "equipo", etiqueta: "Equipo" },
  { valor: "otro", etiqueta: "Otro" },
];

export function etiquetaCategoria(valor) {
  return CATEGORIAS.find((c) => c.valor === valor)?.etiqueta ?? valor;
}

// Solo aplica a herramientas (ver materiales.html, bloque "e-nuevo-campos").
export const TIPOS_HERRAMIENTA = [
  { valor: "manual", etiqueta: "Manual" },
  { valor: "electrica", etiqueta: "Eléctrica" },
  { valor: "inalambrica", etiqueta: "Inalámbrica" },
];

export function etiquetaTipoHerramienta(valor) {
  return TIPOS_HERRAMIENTA.find((t) => t.valor === valor)?.etiqueta ?? valor;
}

/**
 * Escucha en tiempo real los materiales de una obra. Entrega un array
 * ordenado por producto. Devuelve la función para desuscribirse.
 */
export function escucharMateriales(obra, onCambio, onError) {
  if (MODO_DEMO) {
    onCambio(MATERIALES_DEMO.filter((m) => m.obra === obra).sort((a, b) =>
      a.producto.localeCompare(b.producto, "es", { sensitivity: "base" })));
    return () => {};
  }
  return onSnapshot(
    query(materialesRef, where("obra", "==", obra)),
    (snap) => {
      const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      items.sort((a, b) =>
        (a.producto || "").localeCompare(b.producto || "", "es", { sensitivity: "base" }),
      );
      onCambio(items);
    },
    onError,
  );
}

function conTope(promesa, ms, mensaje) {
  return Promise.race([
    promesa,
    new Promise((_, reject) => setTimeout(() => reject(new Error(mensaje)), ms)),
  ]);
}

/**
 * Sube las fotos (o PDFs) de una guía a Storage y devuelve sus datos para
 * guardar junto al movimiento. Puede ser más de una (una guía suele traer
 * varias hojas, o factura + guía de despacho por separado). Se suben UNA vez
 * por lo que se registra en el diálogo correspondiente (aunque sean varios
 * productos a la vez: son las mismas fotos para todos), así que se llama
 * antes de crear el movimiento, no dentro de registrarEntrada/devolverHerramienta.
 *
 * `carpetaBase` separa las fotos de un ingreso ("entradas", el valor por
 * defecto) de las de una devolución de herramienta arrendada ("devoluciones",
 * ver js/herramientas.js) -- mismo mecanismo, distinta carpeta en Storage.
 */
export async function subirFacturasEntrada(archivos, carpetaBase = "entradas") {
  const lista = (archivos || []).filter(Boolean);
  if (!lista.length) return [];
  const carpeta = crypto.randomUUID(); // misma carpeta para todas las fotos de esta guía
  return Promise.all(lista.map(async (original, i) => {
    // Fotos del celular a tamaño completo pesan varios MB y con señal móvil
    // no alcanzaban a subir a tiempo: se achican antes (ver js/imagenes.js).
    const archivo = await comprimirImagen(original);
    // El índice va en la ruta (no solo el nombre) porque dos fotos de la
    // misma guía pueden llegar con el mismo nombre de archivo (p. ej. la
    // cámara del celular nombra "image.jpg" a cada foto que toma): sin
    // esto, la segunda subida pisaría a la primera en Storage.
    const path = `${carpetaBase}/${carpeta}/${i}-${archivo.name}`;
    const archivoRef = ref(storage, path);
    await conTope(
      uploadBytes(archivoRef, archivo, { contentType: archivo.type || undefined }),
      90000,
      `No se pudo subir "${archivo.name}" (se demoró más de 90 s). Revisa la conexión a internet e inténtalo de nuevo.`,
    );
    const url = await getDownloadURL(archivoRef);
    return { nombre: archivo.name, url, path };
  }));
}

/**
 * Fotos de factura/guía de un movimiento, con compatibilidad hacia atrás:
 * los movimientos creados antes de admitir más de una foto traen una sola en
 * `factura` (objeto); los nuevos traen `facturas` (arreglo, puede ir vacío).
 */
export function facturasDe(movimiento) {
  if (movimiento.facturas?.length) return movimiento.facturas;
  return movimiento.factura ? [movimiento.factura] : [];
}

/**
 * N.º de orden de compra de un ingreso. Los registrados sin elegir un PM
 * (antes de corregirlo) guardaban el número escrito en "N.º Orden de
 * Compra" en `documento`, no en `ordenCompraNumero` -- por eso se leen
 * los dos.
 */
export function ocDe(movimiento) {
  return String(movimiento?.ordenCompraNumero || movimiento?.documento || "").trim();
}

/**
 * Asocia a un ítem de un Pedido de Materiales un ingreso que se registró sin
 * él (p. ej. llegó antes de que el PM se cargara en la app, o se ingresó a
 * mano). En una transacción:
 *  - suma lo recibido a ese ítem dentro de la orden de compra `numeroOc` del
 *    PM (la crea si ese PM no tiene una orden con ese número; vacío = la
 *    orden "sin número" del PM, igual que al recibir sin OC);
 *  - enlaza el ingreso con esa orden y ese ítem, dejando anotado quién y
 *    cuándo;
 *  - con `unidadesPorCaja` (el PM lo pidió en cajas y se ingresó en
 *    unidades), al PM se le suman cantidad / unidadesPorCaja cajas;
 *  - con `renombrar`, el producto pasa a llamarse como el ítem del PM.
 * No toca el stock.
 */
export async function asociarIngresoAPm({ movimientoId, pedidoId, pmItemId, numeroOc, unidadesPorCaja, renombrar }) {
  if (MODO_DEMO) bloquearEnDemo();
  const email = usuarioActual()?.email ?? null;
  const numero = String(numeroOc || "").trim();
  const norm = (v) => String(v || "").trim().toLowerCase();
  const redondear = (n) => Math.round(n * 1000) / 1000;
  const porCaja = Number(unidadesPorCaja) > 0 ? Number(unidadesPorCaja) : null;

  // Fuera de la transacción (ahí no se puede consultar): la orden de ese PM
  // con ese número, si ya existe.
  const ordenesSnap = await getDocs(query(collection(db, "ordenes_compra"), where("pmId", "==", pedidoId)));
  const hallada = ordenesSnap.docs.find((d) => norm(d.data().numero) === norm(numero));
  const ordenRef = hallada ? hallada.ref : doc(collection(db, "ordenes_compra"));

  return runTransaction(db, async (tx) => {
    const movRef = doc(db, "movimientos_materiales", movimientoId);
    const pedidoRef = doc(db, "pedidos_materiales", pedidoId);
    const [movSnap, pedidoSnap, ordenSnap] = await Promise.all([
      tx.get(movRef), tx.get(pedidoRef), hallada ? tx.get(ordenRef) : Promise.resolve(null),
    ]);
    if (!movSnap.exists()) throw new Error("El ingreso ya no existe.");
    if (!pedidoSnap.exists()) throw new Error("El Pedido de Materiales ya no existe.");
    const mov = movSnap.data();
    const pedido = pedidoSnap.data();
    if (mov.tipo !== "entrada") throw new Error("Solo se puede asociar un ingreso.");
    if (mov.pmItemId) throw new Error("Este ingreso ya está asociado a un PM.");
    if (mov.trasladoMovimientoId) throw new Error("Un traslado entre obras no viene de un PM.");
    const obraDe = (o) => o || OBRAS[0].valor;
    if (obraDe(mov.obra) !== obraDe(pedido.obra)) {
      throw new Error(`El PM es de ${etiquetaObra(obraDe(pedido.obra))} y el ingreso de ${etiquetaObra(obraDe(mov.obra))}.`);
    }
    const item = (pedido.items || []).find((it) => it.id === pmItemId);
    if (!item) throw new Error("Ese ítem ya no está en el PM.");

    const matRef = doc(db, "materiales", mov.materialId);
    const matSnap = await tx.get(matRef);

    // En la orden lo recibido va en la unidad del PM (cajas, si es en cajas).
    const cant = porCaja
      ? redondear((Number(mov.cantidad) || 0) / porCaja)
      : (Number(mov.unidadesPorCaja ? mov.cajas : mov.cantidad) || 0);
    if (!(cant > 0)) throw new Error("La cantidad del ingreso no es válida.");

    const orden = ordenSnap?.exists() ? ordenSnap.data() : null;
    const itemsCubiertos = [...(orden?.itemsCubiertos || [])];
    const i = itemsCubiertos.findIndex((it) => it.pmItemId === pmItemId);
    if (i >= 0) {
      itemsCubiertos[i] = { ...itemsCubiertos[i], recibido: redondear((Number(itemsCubiertos[i].recibido) || 0) + cant) };
    } else {
      itemsCubiertos.push({ pmItemId, glosa: item.glosa, cantidad: Number(item.cantidad) || 0, recibido: cant });
    }
    if (orden) {
      tx.update(ordenRef, { itemsCubiertos });
    } else {
      tx.set(ordenRef, {
        pmId: pedidoId, numero, proveedor: mov.proveedor || "", itemsCubiertos, archivo: null,
        recibida: false, recibidaEn: null, creadoPor: email, creadoEn: serverTimestamp(),
      });
    }

    tx.update(movRef, {
      ordenCompraId: ordenRef.id,
      // Con una orden ya existente se usa su número tal cual está escrito ahí.
      ordenCompraNumero: orden ? String(orden.numero || "").trim() : numero,
      documento: "",
      pmItemId,
      ...(porCaja ? { cajas: cant, unidadesPorCaja: porCaja } : {}),
      ...(renombrar ? { materialProducto: item.glosa } : {}),
      pmAsociadoPor: email,
      pmAsociadoEn: serverTimestamp(),
    });
    if (matSnap.exists() && (renombrar || porCaja)) {
      tx.update(matRef, {
        ...(renombrar ? { producto: item.glosa } : {}),
        ...(porCaja ? { unidadesPorCaja: porCaja } : {}),
        actualizadoEn: serverTimestamp(),
      });
    }
    return { recibidoAhora: cant };
  });
}

/**
 * Corrige (o agrega) el N.º de orden de compra de ingresos ya registrados
 * -- p. ej. se escribió mal, o llegó con OC y se registró sin ella.
 *
 * Si el ingreso NO viene de un PM, basta con cambiar el número.
 *
 * Si viene de un PM (ordenCompraId), lo recibido quedó descontado del PM
 * dentro de una orden de compra (la "sin número" del pedido, si no se
 * escribió OC): hay que MOVERLO a la orden con el número correcto -- la
 * que ya exista para ese mismo PM, o una nueva --, para que el PM siga
 * cuadrado y en Seguimiento de PMs se vea bajo la OC real. La orden
 * "sin número" que quede vacía se borra (la había creado sola la app).
 * Todo en una sola transacción. Queda anotado quién y cuándo lo corrigió.
 */
export async function corregirOrdenCompra(movimientos, numero) {
  if (MODO_DEMO) bloquearEnDemo();
  const nuevo = String(numero || "").trim();
  if (movimientos.some((m) => m.tipo !== "entrada")) throw new Error("Solo se puede corregir la OC de un ingreso.");
  const email = usuarioActual()?.email ?? null;
  const norm = (v) => String(v || "").trim().toLowerCase();
  const redondear = (n) => Math.round(n * 1000) / 1000;
  // En la orden lo recibido va en la unidad del PM (cajas, si llegó en cajas).
  const cantidadPM = (m) => Number(m.unidadesPorCaja ? m.cajas : m.cantidad) || 0;

  // Fuera de la transacción (ahí no se puede consultar): a qué PM
  // pertenece cada orden actual, y cuál es la orden de destino de ese PM.
  const idsOrigen = [...new Set(movimientos.map((m) => m.ordenCompraId).filter(Boolean))];
  const origenes = new Map(); // id -> datos
  for (const id of idsOrigen) {
    const snap = await getDoc(doc(db, "ordenes_compra", id));
    if (snap.exists()) origenes.set(id, snap.data());
  }
  const destinoPorPm = new Map(); // pmId -> { ref, existe, proveedor }
  for (const o of origenes.values()) {
    if (destinoPorPm.has(o.pmId)) continue;
    const snap = await getDocs(query(collection(db, "ordenes_compra"), where("pmId", "==", o.pmId)));
    const hallada = snap.docs.find((d) => norm(d.data().numero) === norm(nuevo));
    destinoPorPm.set(o.pmId, hallada
      ? { ref: hallada.ref, existe: true }
      : { ref: doc(collection(db, "ordenes_compra")), existe: false, proveedor: o.proveedor || "" });
  }

  await runTransaction(db, async (tx) => {
    // Lecturas primero.
    const ordenes = new Map(); // id -> { ref, data, nueva }
    for (const id of origenes.keys()) {
      const ref = doc(db, "ordenes_compra", id);
      const snap = await tx.get(ref);
      if (snap.exists()) ordenes.set(id, { ref, data: { ...snap.data(), itemsCubiertos: [...(snap.data().itemsCubiertos || [])] } });
    }
    for (const [pmId, d] of destinoPorPm) {
      if (ordenes.has(d.ref.id)) continue;
      const snap = d.existe ? await tx.get(d.ref) : null;
      ordenes.set(d.ref.id, snap?.exists()
        ? { ref: d.ref, data: { ...snap.data(), itemsCubiertos: [...(snap.data().itemsCubiertos || [])] } }
        : { ref: d.ref, nueva: true, data: {
            pmId, numero: nuevo, proveedor: d.proveedor, itemsCubiertos: [], archivo: null,
            recibida: false, recibidaEn: null, creadoPor: email, creadoEn: serverTimestamp(),
          } });
    }

    const tocadas = new Set();
    for (const m of movimientos) {
      let destinoId = null;
      const origen = m.ordenCompraId ? ordenes.get(m.ordenCompraId) : null;
      if (origen && m.pmItemId) {
        const destino = ordenes.get(destinoPorPm.get(origen.data.pmId).ref.id);
        destinoId = destino.ref.id;
        if (destinoId !== m.ordenCompraId) {
          const cant = cantidadPM(m);
          const iOrigen = origen.data.itemsCubiertos.findIndex((it) => it.pmItemId === m.pmItemId);
          const itemOrigen = iOrigen >= 0 ? origen.data.itemsCubiertos[iOrigen] : null;
          if (itemOrigen) {
            const queda = redondear((Number(itemOrigen.recibido) || 0) - cant);
            // En la orden "sin número" (la creó sola la app al recibir) el
            // ítem solo estaba por lo recibido: si queda en 0, se quita.
            // En una orden con número se deja (en 0): pudo anotarse a
            // propósito en Seguimiento de PMs con lo que cubre esa OC.
            const sinNumero = !String(origen.data.numero || "").trim();
            if (queda > 0 || !sinNumero) origen.data.itemsCubiertos[iOrigen] = { ...itemOrigen, recibido: Math.max(0, queda) };
            else origen.data.itemsCubiertos.splice(iOrigen, 1);
          }
          const iDestino = destino.data.itemsCubiertos.findIndex((it) => it.pmItemId === m.pmItemId);
          if (iDestino >= 0) {
            const it = destino.data.itemsCubiertos[iDestino];
            destino.data.itemsCubiertos[iDestino] = { ...it, recibido: redondear((Number(it.recibido) || 0) + cant) };
          } else {
            destino.data.itemsCubiertos.push({
              pmItemId: m.pmItemId,
              glosa: itemOrigen?.glosa || m.materialProducto,
              cantidad: Number(itemOrigen?.cantidad) || cant,
              recibido: cant,
            });
          }
          tocadas.add(m.ordenCompraId);
          tocadas.add(destinoId);
        }
      }
      tx.update(doc(db, "movimientos_materiales", m.id), {
        // Con una orden de destino ya existente, se usa su número tal cual
        // está escrito ahí (p. ej. "OC-7" aunque se haya tecleado "oc-7").
        ordenCompraNumero: destinoId ? String(ordenes.get(destinoId).data.numero || "").trim() : nuevo,
        documento: "",
        ...(destinoId ? { ordenCompraId: destinoId } : {}),
        ocCorregidaPor: email,
        ocCorregidaEn: serverTimestamp(),
      });
    }

    for (const id of tocadas) {
      const o = ordenes.get(id);
      if (o.nueva) tx.set(o.ref, o.data);
      else if (!o.data.itemsCubiertos.length && !String(o.data.numero || "").trim() && !o.data.archivo) tx.delete(o.ref);
      else tx.update(o.ref, { itemsCubiertos: o.data.itemsCubiertos });
    }
  });
}

/**
 * Agrega fotos de la guía a ingresos que ya están registrados (p. ej. quien
 * recibió el material no le sacó foto en el momento). Se suman a las que ya
 * tuvieran, a todos los movimientos de esa misma guía a la vez. Es lo único
 * que se puede cambiar de un movimiento (ver firestore.rules).
 */
export async function agregarFacturasAIngreso(movimientos, facturasNuevas) {
  if (MODO_DEMO) bloquearEnDemo();
  if (!facturasNuevas?.length) throw new Error("Elige al menos una foto o archivo de la guía.");
  const batch = writeBatch(db);
  for (const m of movimientos) {
    batch.update(doc(db, "movimientos_materiales", m.id), {
      facturas: [...facturasDe(m), ...facturasNuevas],
    });
  }
  await batch.commit();
}

/**
 * Registra material entrante: si `materialId` viene vacío, crea el producto
 * (con correlativo automático "item") con el stock inicial recibido; si viene
 * un id existente, solo suma esa cantidad a su stock. En ambos casos deja un
 * movimiento de tipo "entrada" en el historial. Todo en una sola transacción.
 */
export async function registrarEntrada({ materialId, nuevoMaterial, cantidadRecibida, cantidadPedido, cajas, unidadesPorCaja, proveedor, documento, motivo, observacionRecepcion, ubicacion, ordenCompraId, ordenCompraNumero, pmItemId, fleteId, fleteEmpresa, facturas, tipoAdquisicion, empresaArriendo }) {
  if (MODO_DEMO) bloquearEnDemo();
  const cant = Number(cantidadRecibida);
  if (!(cant > 0)) throw new Error("La cantidad recibida debe ser mayor que cero.");
  // Si llegó en cajas (ver "Viene en cajas" en materiales.html): al stock
  // entra el total de unidades (cantidadRecibida), pero en la orden de
  // compra se descuenta en la unidad del PM (cajas = cantidadPedido).
  const porCaja = Number(unidadesPorCaja) > 0 ? Number(unidadesPorCaja) : null;
  const cantPedido = Number(cantidadPedido) > 0 ? Number(cantidadPedido) : cant;

  const email = usuarioActual()?.email ?? null;
  const nuevoMovRef = doc(movimientosRef);

  const resultado = await runTransaction(db, async (tx) => {
    let materialDoc, productoNombre, categoriaMovimiento, obraMovimiento, resultante;

    // Si este ingreso viene de un ítem puntual de una orden de compra, hay
    // que leerla ANTES de cualquier escritura (regla de las transacciones
    // de Firestore: todas las lecturas van primero) para poder descontar
    // lo recibido de lo pedido en esa orden.
    let ordenDoc = null;
    let ordenSnap = null;
    if (ordenCompraId && pmItemId) {
      ordenDoc = doc(db, "ordenes_compra", ordenCompraId);
      ordenSnap = await tx.get(ordenDoc);
    }

    if (materialId) {
      materialDoc = doc(db, "materiales", materialId);
      const snap = await tx.get(materialDoc);
      if (!snap.exists()) throw new Error("El material ya no existe.");
      productoNombre = snap.data().producto;
      categoriaMovimiento = snap.data().categoria;
      obraMovimiento = snap.data().obra || OBRAS[0].valor;
      const actual = Number(snap.data().stock) || 0;
      resultante = Math.round((actual + cant) * 1000) / 1000;
      // La ubicación solo se toca si se indicó una -- si se deja en blanco
      // (p. ej. no se sabía en ese momento), no borra la que ya tenía.
      tx.update(materialDoc, {
        stock: resultante,
        actualizadoEn: serverTimestamp(),
        ...(ubicacion?.trim() ? { ubicacion: ubicacion.trim() } : {}),
        // Se recuerda para proponerlo la próxima vez que llegue en cajas.
        ...(porCaja ? { unidadesPorCaja: porCaja } : {}),
      });
    } else {
      if (!nuevoMaterial?.producto?.trim()) throw new Error("Indica el nombre del producto.");
      const contadorSnap = await tx.get(contadorMaterialesDoc);
      const item = (Number(contadorSnap.data()?.valor) || 0) + 1;
      tx.set(contadorMaterialesDoc, { valor: item }, { merge: true });

      materialDoc = doc(materialesRef);
      productoNombre = nuevoMaterial.producto.trim();
      categoriaMovimiento = nuevoMaterial.categoria;
      obraMovimiento = nuevoMaterial.obra || OBRAS[0].valor;
      resultante = cant;
      tx.set(materialDoc, {
        item,
        producto: productoNombre,
        categoria: nuevoMaterial.categoria,
        obra: obraMovimiento,
        unidad: nuevoMaterial.unidad.trim(),
        medida: nuevoMaterial.medida?.trim() || "",
        centroGestion: nuevoMaterial.centroGestion?.trim() || "",
        centroCosto: nuevoMaterial.centroCosto?.trim() || "",
        stock: cant,
        stockMinimo: Number(nuevoMaterial.stockMinimo) || 0,
        ubicacion: nuevoMaterial.ubicacion?.trim() || "",
        descripcion: nuevoMaterial.descripcion?.trim() || "",
        tipoHerramienta: nuevoMaterial.categoria === "herramienta" ? (nuevoMaterial.tipoHerramienta?.trim() || "") : "",
        ...(porCaja ? { unidadesPorCaja: porCaja } : {}),
        creadoPor: email,
        creadoEn: serverTimestamp(),
        actualizadoEn: serverTimestamp(),
      });
    }

    tx.set(nuevoMovRef, {
      materialId: materialDoc.id,
      materialProducto: productoNombre,
      categoria: categoriaMovimiento,
      obra: obraMovimiento,
      tipo: "entrada",
      cantidad: cant,
      stockResultante: resultante,
      proveedor: proveedor?.trim() || "",
      documento: documento?.trim() || "",
      motivo: motivo?.trim() || "Llegada de material",
      // Solo aplica a ítems elegidos de un Pedido de Materiales: por si
      // llegó distinto a lo pedido (otra cantidad, cambiaron de marca...),
      // sin mezclarlo con el motivo general de todo el registro.
      observacionRecepcion: observacionRecepcion?.trim() || "",
      ordenCompraId: ordenCompraId || null,
      ordenCompraNumero: ordenCompraNumero?.trim() || "",
      pmItemId: pmItemId || null,
      fleteId: fleteId || null,
      fleteEmpresa: fleteEmpresa?.trim() || "",
      facturas: facturas || [],
      // Solo si llegó en cajas: cuántas y cuántas unidades traía cada una
      // ("cantidad" ya es el total en unidades).
      cajas: porCaja ? (Number(cajas) || null) : null,
      unidadesPorCaja: porCaja,
      // Solo aplica a herramientas: si esta llegada es de una herramienta
      // arrendada (no comprada), hay que poder verla después como
      // "pendiente por devolver" -- ver herramientas.js/crearArriendo, que
      // se llama aparte con el id de este movimiento (movimientoEntradaId).
      tipoAdquisicion: tipoAdquisicion || null,
      empresaArriendo: tipoAdquisicion === "arrendada" ? (empresaArriendo?.trim() || "") : "",
      responsable: email,
      fecha: serverTimestamp(),
    });

    // Descuenta lo recibido de lo pedido en esa orden de compra, para
    // saber cuánto queda pendiente de ese ítem del PM.
    if (ordenDoc && ordenSnap?.exists()) {
      const itemsCubiertos = (ordenSnap.data().itemsCubiertos || []).map((it) =>
        it.pmItemId === pmItemId
          ? { ...it, recibido: Math.round(((Number(it.recibido) || 0) + cantPedido) * 1000) / 1000 }
          : it,
      );
      tx.update(ordenDoc, { itemsCubiertos });
    }

    return { materialId: materialDoc.id, materialProducto: productoNombre, obra: obraMovimiento };
  });

  // Id del material y del movimiento recién creados: los necesita el
  // llamador para, si esto era una herramienta arrendada, dejar registrado
  // aparte que queda pendiente por devolver (ver herramientas.js).
  return { ...resultado, movimientoId: nuevoMovRef.id };
}

/**
 * Traslado de material entre obras (ej: llega a ST5 algo que estaba en
 * CCLP II): en UNA sola transacción descuenta el stock del producto en la
 * obra de origen (no deja bajar de 0) y lo suma en la obra de destino --
 * al producto que ya exista allá con el mismo nombre (`materialDestinoId`)
 * o, si no hay, crea uno nuevo copiando la ficha del de origen. Deja dos
 * movimientos: una "salida" en la obra de origen y una "entrada" en la de
 * destino, que se apuntan entre sí (trasladoMovimientoId).
 */
export async function registrarTraslado({ materialOrigenId, materialDestinoId, obraDestino, cantidad, ubicacion, motivo, facturas, fleteId, fleteEmpresa }) {
  if (MODO_DEMO) bloquearEnDemo();
  const cant = Number(cantidad);
  if (!(cant > 0)) throw new Error("La cantidad debe ser mayor que cero.");
  if (!obraDestino) throw new Error("Falta la obra de destino.");

  const email = usuarioActual()?.email ?? null;
  const origenDoc = doc(db, "materiales", materialOrigenId);
  const movSalidaRef = doc(movimientosRef);
  const movEntradaRef = doc(movimientosRef);

  return runTransaction(db, async (tx) => {
    // Todas las lecturas primero (regla de las transacciones de Firestore).
    const origenSnap = await tx.get(origenDoc);
    if (!origenSnap.exists()) throw new Error("El producto ya no existe en la obra de origen.");
    const origen = origenSnap.data();
    const obraOrigen = origen.obra || OBRAS[0].valor;
    if (obraOrigen === obraDestino) throw new Error("La obra de origen y la de destino son la misma.");

    let destinoDoc = materialDestinoId ? doc(db, "materiales", materialDestinoId) : null;
    let destinoSnap = destinoDoc ? await tx.get(destinoDoc) : null;
    if (destinoSnap && !destinoSnap.exists()) { destinoDoc = null; destinoSnap = null; }
    const contadorSnap = destinoDoc ? null : await tx.get(contadorMaterialesDoc);

    const disponible = Number(origen.stock) || 0;
    if (cant > disponible) {
      throw new Error(`No hay stock suficiente en ${etiquetaObra(obraOrigen)} (disponible: ${disponible}).`);
    }
    const resultanteOrigen = Math.round((disponible - cant) * 1000) / 1000;
    tx.update(origenDoc, { stock: resultanteOrigen, actualizadoEn: serverTimestamp() });

    let resultanteDestino;
    if (destinoDoc) {
      resultanteDestino = Math.round(((Number(destinoSnap.data().stock) || 0) + cant) * 1000) / 1000;
      tx.update(destinoDoc, {
        stock: resultanteDestino,
        actualizadoEn: serverTimestamp(),
        ...(ubicacion?.trim() ? { ubicacion: ubicacion.trim() } : {}),
      });
    } else {
      const item = (Number(contadorSnap.data()?.valor) || 0) + 1;
      tx.set(contadorMaterialesDoc, { valor: item }, { merge: true });
      destinoDoc = doc(materialesRef);
      resultanteDestino = cant;
      tx.set(destinoDoc, {
        item,
        producto: origen.producto,
        categoria: origen.categoria,
        obra: obraDestino,
        unidad: origen.unidad || "",
        medida: origen.medida || "",
        centroGestion: origen.centroGestion || "",
        centroCosto: origen.centroCosto || "",
        stock: cant,
        stockMinimo: Number(origen.stockMinimo) || 0,
        ubicacion: ubicacion?.trim() || "",
        descripcion: origen.descripcion || "",
        tipoHerramienta: origen.tipoHerramienta || "",
        creadoPor: email,
        creadoEn: serverTimestamp(),
        actualizadoEn: serverTimestamp(),
      });
    }

    const etiquetaOrigen = etiquetaObra(obraOrigen);
    const etiquetaDestino = etiquetaObra(obraDestino);
    tx.set(movSalidaRef, {
      materialId: materialOrigenId,
      materialProducto: origen.producto,
      categoria: origen.categoria,
      obra: obraOrigen,
      tipo: "salida",
      cantidad: cant,
      stockResultante: resultanteOrigen,
      supervisor: "",
      actividad: `Traslado a ${etiquetaDestino}`,
      zona: "",
      personaRetira: `Obra ${etiquetaDestino}`,
      numeroVale: "",
      observacion: motivo?.trim() || "",
      trasladoObra: obraDestino,
      trasladoMovimientoId: movEntradaRef.id,
      responsable: email,
      fecha: serverTimestamp(),
    });
    tx.set(movEntradaRef, {
      materialId: destinoDoc.id,
      materialProducto: origen.producto,
      categoria: origen.categoria,
      obra: obraDestino,
      tipo: "entrada",
      cantidad: cant,
      stockResultante: resultanteDestino,
      proveedor: `Traslado desde ${etiquetaOrigen}`,
      documento: "",
      motivo: motivo?.trim() || `Traslado desde ${etiquetaOrigen}`,
      observacionRecepcion: "",
      ordenCompraId: null,
      ordenCompraNumero: "",
      pmItemId: null,
      fleteId: fleteId || null,
      fleteEmpresa: fleteEmpresa?.trim() || "",
      facturas: facturas || [],
      tipoAdquisicion: null,
      empresaArriendo: "",
      trasladoObra: obraOrigen,
      trasladoMovimientoId: movSalidaRef.id,
      responsable: email,
      fecha: serverTimestamp(),
    });

    return { materialId: destinoDoc.id, materialProducto: origen.producto, obra: obraDestino };
  });
}

/**
 * Registra la salida de material de un producto existente: descuenta stock
 * (no deja bajar de 0) y deja un movimiento de tipo "salida" con la
 * trazabilidad de a quién/para qué se entregó.
 */
export async function registrarSalida(materialId, {
  cantidad, supervisor, actividad, zona, personaRetira, numeroVale, observacion,
}) {
  if (MODO_DEMO) bloquearEnDemo();
  const cant = Number(cantidad);
  if (!(cant > 0)) throw new Error("La cantidad debe ser mayor que cero.");
  if (!personaRetira?.trim()) throw new Error("Indica quién retira el material.");

  const email = usuarioActual()?.email ?? null;
  const materialDoc = doc(db, "materiales", materialId);

  await runTransaction(db, async (tx) => {
    const snap = await tx.get(materialDoc);
    if (!snap.exists()) throw new Error("El material ya no existe.");

    const actual = Number(snap.data().stock) || 0;
    if (cant > actual) throw new Error(`No hay stock suficiente (disponible: ${actual}).`);
    const resultante = Math.round((actual - cant) * 1000) / 1000;

    tx.update(materialDoc, { stock: resultante, actualizadoEn: serverTimestamp() });

    const nuevoMov = doc(movimientosRef);
    tx.set(nuevoMov, {
      materialId,
      materialProducto: snap.data().producto,
      categoria: snap.data().categoria,
      obra: snap.data().obra || OBRAS[0].valor,
      tipo: "salida",
      cantidad: cant,
      stockResultante: resultante,
      supervisor: supervisor?.trim() || "",
      actividad: actividad?.trim() || "",
      zona: zona?.trim() || "",
      personaRetira: personaRetira.trim(),
      numeroVale: numeroVale?.trim() || "",
      observacion: observacion?.trim() || "",
      responsable: email,
      fecha: serverTimestamp(),
    });
  });
}

/**
 * Elimina un material del catálogo. No borra su historial de movimientos
 * (son un registro inmutable: quedan con el nombre del producto igual, aunque
 * ya no exista la ficha).
 */
export async function eliminarMaterial(materialId) {
  if (MODO_DEMO) bloquearEnDemo();
  await deleteDoc(doc(db, "materiales", materialId));
}

/**
 * Marca o desmarca un material como "no se repone" (ej: un equipo único que
 * no se va a volver a comprar). Mientras esté marcado, no cuenta como alerta
 * de stock aunque esté bajo o en cero.
 */
export async function marcarSinReposicion(materialId, sinReposicion) {
  if (MODO_DEMO) bloquearEnDemo();
  await updateDoc(doc(db, "materiales", materialId), { sinReposicion: !!sinReposicion });
}

/** Cambia el stock mínimo (alerta de stock bajo) de un producto. 0 = sin mínimo. */
export async function actualizarStockMinimo(materialId, stockMinimo) {
  if (MODO_DEMO) bloquearEnDemo();
  const valor = Number(stockMinimo);
  if (stockMinimo === "" || !(valor >= 0)) throw new Error("Indica un stock mínimo de 0 o más.");
  await updateDoc(doc(db, "materiales", materialId), {
    stockMinimo: Math.round(valor * 1000) / 1000,
    actualizadoEn: serverTimestamp(),
  });
}

/**
 * Escucha en tiempo real el historial de movimientos de una obra (entradas y
 * salidas), más recientes primero. Devuelve la función para desuscribirse.
 */
export function escucharMovimientos(obra, onCambio, onError, { max = 300 } = {}) {
  if (MODO_DEMO) {
    onCambio(MOVIMIENTOS_DEMO.filter((m) => m.obra === obra).sort((a, b) => b.fecha.toDate() - a.fecha.toDate()));
    return () => {};
  }
  const q = query(movimientosRef, where("obra", "==", obra), orderBy("fecha", "desc"), limit(max));
  return onSnapshot(
    q,
    (snap) => onCambio(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
    onError,
  );
}

/**
 * Escucha en tiempo real TODOS los ingresos (entradas) de una obra, más
 * recientes primero -- para el detalle de lo que llegó de cada ítem de PM
 * en Seguimiento de PMs. Sin límite (a diferencia de escucharMovimientos)
 * para que no falten ingresos antiguos, y ordenado acá para no necesitar
 * un índice compuesto.
 */
export function escucharIngresos(obra, onCambio, onError) {
  const ordenar = (items) => items.sort((a, b) => (b.fecha?.toDate?.() || 0) - (a.fecha?.toDate?.() || 0));
  if (MODO_DEMO) {
    onCambio(ordenar(MOVIMIENTOS_DEMO.filter((m) => m.obra === obra && m.tipo === "entrada")));
    return () => {};
  }
  return onSnapshot(
    query(movimientosRef, where("obra", "==", obra), where("tipo", "==", "entrada")),
    (snap) => onCambio(ordenar(snap.docs.map((d) => ({ id: d.id, ...d.data() })))),
    onError,
  );
}

/**
 * Escucha en tiempo real TODOS los movimientos de un producto (para su
 * ficha de detalle), más recientes primero. Se ordena acá y no en la
 * consulta para no necesitar un índice compuesto materialId+fecha.
 */
export function escucharMovimientosDeMaterial(materialId, onCambio, onError) {
  const ordenar = (items) => items.sort((a, b) => (b.fecha?.toDate?.() || 0) - (a.fecha?.toDate?.() || 0));
  if (MODO_DEMO) {
    onCambio(ordenar(MOVIMIENTOS_DEMO.filter((m) => m.materialId === materialId)));
    return () => {};
  }
  return onSnapshot(
    query(movimientosRef, where("materialId", "==", materialId)),
    (snap) => onCambio(ordenar(snap.docs.map((d) => ({ id: d.id, ...d.data() })))),
    onError,
  );
}

/** Devuelve el estado del stock frente al mínimo: 'ok' | 'bajo' | 'cero'. */
export function nivelStock(material) {
  if (material.sinReposicion) return "ok";
  const stock = Number(material.stock) || 0;
  const min = Number(material.stockMinimo) || 0;
  if (stock <= 0) return "cero";
  if (min > 0 && stock <= min) return "bajo";
  return "ok";
}
