// ─────────────────────────────────────────────────────────────────────────────
// Asociar a un PM un ingreso que se registró sin él (corrección de datos).
// ─────────────────────────────────────────────────────────────────────────────
// Caso típico: el producto llegó, pero se ingresó "a mano" (sin elegirlo del
// PM), así que en el PM sigue figurando como no recibido. Este script, en
// una transacción:
//   - suma lo recibido al ítem del PM dentro de la orden de compra indicada
//     (lo agrega a la orden si no estaba),
//   - enlaza el movimiento de entrada con esa orden y ese ítem,
//   - con --renombrar, le pone al producto (y al movimiento) el nombre del
//     ítem del PM, para que los próximos ingresos lo reconozcan solos.
//   - con --por-caja N, si el PM lo pidió en cajas y se ingresó en unidades:
//     al PM se le suman cantidad / N cajas, y el ingreso y el producto quedan
//     anotados con N unidades por caja (igual que "Viene en cajas").
// No toca el stock.
//
// Uso (desde esta carpeta):
//   GOOGLE_APPLICATION_CREDENTIALS="/ruta/clave.json" node asociar-ingreso-pm.mjs \
//     --mov <movimientoId> --item <pmItemId> --oc <ordenCompraId> [--renombrar] [--por-caja N] [--aplicar]
// Sin --aplicar solo muestra lo que haría.
// ─────────────────────────────────────────────────────────────────────────────

import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

initializeApp({ credential: applicationDefault(), projectId: "inventario-bodega-obra" });
const db = getFirestore();

const arg = (nombre) => {
  const i = process.argv.indexOf(nombre);
  return i !== -1 ? process.argv[i + 1] : null;
};
const movId = arg("--mov");
const itemId = arg("--item");
const ocId = arg("--oc");
const renombrar = process.argv.includes("--renombrar");
const aplicar = process.argv.includes("--aplicar");
const porCajaArg = arg("--por-caja");
const porCaja = porCajaArg ? Number(porCajaArg) : null;
if (porCajaArg && !(porCaja > 0)) {
  console.error("--por-caja debe ser un número mayor que cero.");
  process.exit(1);
}
if (!movId || !itemId || !ocId) {
  console.error("Faltan argumentos: --mov <id> --item <pmItemId> --oc <ordenCompraId>");
  process.exit(1);
}
const redondear = (n) => Math.round(n * 1000) / 1000;

await db.runTransaction(async (tx) => {
  const movRef = db.doc(`movimientos_materiales/${movId}`);
  const ocRef = db.doc(`ordenes_compra/${ocId}`);
  const [movSnap, ocSnap] = await Promise.all([tx.get(movRef), tx.get(ocRef)]);
  if (!movSnap.exists) throw new Error(`No existe el movimiento ${movId}.`);
  if (!ocSnap.exists) throw new Error(`No existe la orden de compra ${ocId}.`);
  const mov = movSnap.data();
  const oc = ocSnap.data();
  if (mov.tipo !== "entrada") throw new Error("El movimiento no es un ingreso.");
  if (mov.pmItemId) throw new Error(`El ingreso ya está asociado a un ítem de PM (${mov.pmItemId}).`);

  const pmRef = db.doc(`pedidos_materiales/${oc.pmId}`);
  const matRef = db.doc(`materiales/${mov.materialId}`);
  const [pmSnap, matSnap] = await Promise.all([tx.get(pmRef), tx.get(matRef)]);
  if (!pmSnap.exists) throw new Error(`No existe el PM ${oc.pmId} de esa orden.`);
  const item = (pmSnap.data().items || []).find((it) => it.id === itemId);
  if (!item) throw new Error(`El ítem ${itemId} no está en el PM ${pmSnap.data().numero}.`);
  if (pmSnap.data().obra && mov.obra && pmSnap.data().obra !== mov.obra) {
    throw new Error(`El PM es de la obra ${pmSnap.data().obra} y el ingreso de ${mov.obra}.`);
  }

  // En la orden lo recibido va en la unidad del PM (cajas, si llegó en cajas).
  const cajas = porCaja ? redondear((Number(mov.cantidad) || 0) / porCaja) : null;
  const cant = porCaja ? cajas : (Number(mov.unidadesPorCaja ? mov.cajas : mov.cantidad) || 0);
  const items = [...(oc.itemsCubiertos || [])];
  const i = items.findIndex((it) => it.pmItemId === itemId);
  const antes = i >= 0 ? Number(items[i].recibido) || 0 : 0;
  if (i >= 0) items[i] = { ...items[i], recibido: redondear(antes + cant) };
  else items.push({ pmItemId: itemId, glosa: item.glosa, cantidad: Number(item.cantidad) || 0, recibido: cant });

  console.log(`Ingreso:  ${mov.materialProducto} — ${mov.cantidad} (${mov.fecha?.toDate?.().toLocaleString("es-CL")})`);
  console.log(`PM:       ${pmSnap.data().numero} — ítem "${item.glosa}" (pedido ${item.cantidad} ${item.unidad || ""})`);
  console.log(`OC:       ${oc.numero || "(sin número)"} — recibido de ese ítem: ${antes} -> ${redondear(antes + cant)}`);
  if (renombrar) console.log(`Producto: "${matSnap.data()?.producto}" -> "${item.glosa}"`);
  if (porCaja) console.log(`Cajas:    ${mov.cantidad} unidades = ${cajas} caja(s) de ${porCaja}`);

  if (!aplicar) {
    console.log("\n(Solo vista previa. Para aplicar, agrega --aplicar)");
    return;
  }
  tx.update(ocRef, { itemsCubiertos: items });
  tx.update(movRef, {
    ordenCompraId: ocId,
    ordenCompraNumero: String(oc.numero || "").trim(),
    documento: "",
    pmItemId: itemId,
    ...(renombrar ? { materialProducto: item.glosa } : {}),
    ...(porCaja ? { cajas, unidadesPorCaja: porCaja } : {}),
    pmAsociadoDespues: FieldValue.serverTimestamp(),
  });
  if ((renombrar || porCaja) && matSnap.exists) {
    tx.update(matRef, {
      ...(renombrar ? { producto: item.glosa } : {}),
      ...(porCaja ? { unidadesPorCaja: porCaja } : {}),
      actualizadoEn: FieldValue.serverTimestamp(),
    });
  }
  console.log("\n✔ Corrección aplicada.");
});
