/**
 * UX: bloquea elegir "Cuenta de cliente" (pay_later) en el POS si el cliente NO está
 * autorizado a cuenta corriente (use_partner_credit_limit) o supera su límite.
 *
 * IMPORTANTE: esto es solo experiencia de usuario (frenar temprano con un mensaje claro).
 * La garantía real es el guard de backend en pos.order (_check_cta_cte_autorizada),
 * que NO se saltea aunque este JS falle o quede desactualizado.
 *
 * Nombres de API del POS O19 (addNewPaymentLine, currentOrder, get_partner,
 * get_total_with_tax, paymentMethod.type) son volátiles entre versiones: validar
 * corriendo el POS y reapuntar si cambió alguno.
 */
import { PaymentScreen } from "@point_of_sale/app/screens/payment_screen/payment_screen";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { _t } from "@web/core/l10n/translation";
import { onMounted } from "@odoo/owl";

const CAMPOS_CREDITO = ["use_partner_credit_limit", "credit_limit", "credit"];

/** Trae del servidor la autorización, el límite y la deuda ACTUALES del cliente.
 *  La caja guarda los clientes en el navegador y, al recargar, el servidor sólo
 *  refresca los de la carga inicial: un cliente buscado antes de que lo autoricen
 *  queda con la copia vieja (caso BUISOLS, 30/11). Actualiza también el registro de
 *  la caja para que el botón y el "Disponible" se vean bien. Sin conexión o ante
 *  cualquier error, devuelve el cliente tal como está en la caja. */
async function clienteConCreditoActual(pos, partner) {
    if (!partner || typeof partner.id !== "number") {
        return partner;
    }
    let res;
    try {
        // data.read con campos acotados actualiza el registro de la caja y su copia
        // en el navegador (IndexedDB), así la próxima recarga ya arranca bien.
        res = await pos.data.read("res.partner", [partner.id], CAMPOS_CREDITO);
    } catch {
        return partner;
    }
    const fila = Array.isArray(res) ? res.find((r) => r && r.id === partner.id) : null;
    if (!fila) {
        return partner;
    }
    const vals = {};
    for (const f of CAMPOS_CREDITO) {
        vals[f] = fila[f];
    }
    if (typeof partner.update === "function") {
        try {
            partner.update(vals, { omitUnknownField: true });
        } catch {
            // si no se puede actualizar el registro, igual se decide con lo leído
        }
    }
    return { name: partner.name, id: partner.id, ...vals };
}

/** O19 renombró la API del order a camelCase (getPartner, getTotalWithTax);
 *  resolver con fallback para tolerar ambas variantes. */
function partnerDe(order) {
    if (!order) return null;
    if (typeof order.getPartner === "function") return order.getPartner();
    if (typeof order.get_partner === "function") return order.get_partner();
    return order.partner_id || null;
}
/** O19 no tiene `getTotalWithTax()` ni `get_total_with_tax()`: el total con
 *  impuestos de la venta en curso es el getter `totalDue` (y `priceIncl` como
 *  respaldo). Mientras se llamaba a los nombres viejos esto devolvia SIEMPRE 0,
 *  asi que el control de limite comparaba la deuda contra si misma y dejaba
 *  pasar cualquier venta con el cliente ya en el tope. */
function totalDe(order) {
    if (!order) return 0;
    if (typeof order.totalDue === "number") return order.totalDue;
    if (typeof order.priceIncl === "number") return order.priceIncl;
    if (typeof order.getTotalWithTax === "function") return order.getTotalWithTax();
    return 0;
}

/** ¿Es el medio de cuenta corriente? pay_later que no sea cheque ni retención
 *  (`yg_es_retencion` lo define yaguven_pos_cheque_settle; si no está instalado, es undefined). */
function esCtaCte(paymentMethod) {
    return Boolean(paymentMethod && paymentMethod.type === "pay_later" &&
                   !paymentMethod.is_check && !paymentMethod.yg_es_retencion);
}

patch(PaymentScreen.prototype, {
    setup() {
        super.setup(...arguments);
        onMounted(() => {
            const partner = partnerDe(this.currentOrder);
            if (partner) {
                clienteConCreditoActual(this.pos, partner);
            }
        });
    },

    async addNewPaymentLine(paymentMethod) {
        // El cheque (yaguven_pos_cheque) y la retención (yaguven_pos_cheque_settle) también
        // son pay_later en Odoo 20, pero NO son cuenta corriente: no se ocultan ni se
        // bloquean por el crédito.
        if (esCtaCte(paymentMethod)) {
            const order = this.currentOrder;
            const partner = await clienteConCreditoActual(this.pos, partnerDe(order));
            const motivo = this._ctaCteBloqueada(partner);
            if (motivo) {
                this.dialog.add(AlertDialog, {
                    title: _t("Cuenta corriente no autorizada"),
                    body: motivo,
                });
                return false;
            }
        }
        return super.addNewPaymentLine(...arguments);
    },

    /** True si el botón "Cuenta de cliente" debe OCULTARSE para el cliente actual:
     *  cliente no autorizado, o con su saldo pendiente ya en (o sobre) el límite.
     *  Sin cliente seleccionado se muestra (el click pide seleccionar uno). */
    ctaCteOculto(paymentMethod) {
        if (!esCtaCte(paymentMethod)) {
            return false;
        }
        const partner = partnerDe(this.currentOrder);
        if (!partner) {
            return false;
        }
        if (!partner.use_partner_credit_limit) {
            return true;
        }
        const limite = partner.credit_limit || 0;
        if (!limite) {
            return false; // límite 0 = sin tope: se muestra sin leyenda
        }
        return (partner.credit || 0) >= limite;
    },

    /** Texto "Disponible $X" para el botón pay_later (lo que falta para completar
     *  el límite: límite - saldo pendiente de cobro), o null si no corresponde. */
    ctaCteDisponible(paymentMethod) {
        if (!esCtaCte(paymentMethod)) {
            return null;
        }
        const partner = partnerDe(this.currentOrder);
        if (!partner || !partner.use_partner_credit_limit) {
            return null;
        }
        const limite = partner.credit_limit || 0;
        const disponible = limite - (partner.credit || 0);
        if (!limite || disponible <= 0) {
            return null;
        }
        return _t("Disponible %s", this.pos.formatCurrency(disponible));
    },

    /** Devuelve el mensaje de bloqueo, o false si está habilitado. */
    _ctaCteBloqueada(partner) {
        if (!partner) {
            return _t("Seleccioná un cliente para cobrar a cuenta corriente.");
        }
        if (!partner.use_partner_credit_limit) {
            return _t(
                "El cliente «%s» no está autorizado para cuenta corriente. " +
                "Cobrá el ticket (efectivo/tarjeta) antes de cerrarlo.",
                partner.name
            );
        }
        const limite = partner.credit_limit || 0;
        const deuda = partner.credit || 0;
        const total = totalDe(this.currentOrder);
        if (limite && deuda + total > limite) {
            return _t(
                "El cliente «%s» supera su límite de crédito autorizado.",
                partner.name
            );
        }
        return false;
    },
});
