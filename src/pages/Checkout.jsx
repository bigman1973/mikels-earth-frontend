import { useEffect, useRef, useState } from 'react';
import { useCart } from '../context/CartContext';
import { useNavigate } from 'react-router-dom';
import { Package, CreditCard, Truck, ShoppingBag, AlertTriangle } from 'lucide-react';
// eslint-disable-next-line no-unused-vars -- JSX uses the namespace `<motion.*>`.
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { createCheckoutSession, createSubscriptionCheckout } from '../services/stripeService';
import { formatEuro } from '../utils/formatMoney';
import { deliveryEligibility } from '../utils/deliveryPolicy';
import { hasMarketingConsent, trackMetaInitiateCheckout } from '../utils/metaPixel';
import { trackGA4BeginCheckout } from '../utils/googleAnalytics';
import { isReservationSale } from '../utils/reservationSale';
import { getIndependentPackIdentity } from '../utils/independentPacks';
import { CART_PROMOTION_REVIEW_MESSAGE } from '../utils/cartPromotionValidation';
import { canValidateCouponForCart } from '../utils/promotionProtection';

const Checkout = () => {
  const {
    cart, getCartTotal, getItemPrice, appliedDiscount, getDiscountAmount,
    updateItemPrices, couponMessage, promotionReviewReady, promotionReviewError, retryPromotionReview,
    revalidateDiscountForCheckout,
    applyDiscountCode, removeDiscountCode, couponError,
  } = useCart();
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [priceMismatchWarning, setPriceMismatchWarning] = useState(null);
  const [codeInput, setCodeInput] = useState('');
  const [codeMessage, setCodeMessage] = useState('');
  const [validatingCoupon, setValidatingCoupon] = useState(false);
  const checkoutEntryTracked = useRef({ meta: false, ga4: false });

  useEffect(() => {
    const trackCheckoutEntry = () => {
      if (!promotionReviewReady || promotionReviewError || !cart.length) return;
      if (cart.some(item => !String(item.sku || '').trim())) return;

      const total = getCartTotal();
      if (!Number.isFinite(total) || total < 0) return;

      // A true result means queued, not a delivery receipt. Keep the channels
      // independent so accepting statistics cannot consume the marketing event.
      if (!checkoutEntryTracked.current.meta) {
        checkoutEntryTracked.current.meta = trackMetaInitiateCheckout(cart, total, getItemPrice);
      }
      if (!checkoutEntryTracked.current.ga4) {
        checkoutEntryTracked.current.ga4 = trackGA4BeginCheckout(cart, total, getItemPrice);
      }
    };

    const consentEvents = ['CookiebotOnConsentReady', 'CookiebotOnAccept', 'CookiebotOnDecline'];
    consentEvents.forEach(event => window.addEventListener(event, trackCheckoutEntry));
    trackCheckoutEntry();
    return () => consentEvents.forEach(event => window.removeEventListener(event, trackCheckoutEntry));
  }, [cart, promotionReviewReady, promotionReviewError, getCartTotal, getItemPrice]);

  const applyCode = async () => {
    setValidatingCoupon(true);
    try {
      const result = await applyDiscountCode(codeInput);
      setCodeMessage(result.message);
      if (result.success) setCodeInput('');
    } finally {
      setValidatingCoupon(false);
    }
  };
  
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    phone: '',
    address: '',
    city: '',
    postal_code: '',
    country: 'España',
    notes: ''
  });
  
  const [needsInvoice, setNeedsInvoice] = useState(false);
  const [invoiceData, setInvoiceData] = useState({
    fiscalName: '',
    nif: '',
    fiscalAddress: '',
    fiscalCity: '',
    fiscalPostalCode: ''
  });

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: value
    }));
  };
  
  const handleInvoiceInputChange = (e) => {
    const { name, value } = e.target;
    setInvoiceData(prev => ({
      ...prev,
      [name]: value
    }));
  };

  const validateForm = () => {
    const required = ['name', 'email', 'phone', 'address', 'city', 'postal_code'];
    const fieldLabels = { name: 'Nombre', email: 'Email', phone: 'Teléfono', address: 'Dirección', city: 'Ciudad', postal_code: 'Código Postal' };
    for (const field of required) {
      if (!formData[field]) {
        setError(`Por favor, completa el campo: ${fieldLabels[field] || field}`);
        return false;
      }
    }
    
    // Validate email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(formData.email)) {
      setError('Por favor, introduce un email válido');
      return false;
    }

    const eligibility = deliveryEligibility({
      country: formData.country,
      postalCode: formData.postal_code,
      orderTotal: getCartTotal(),
    });
    if (!eligibility.eligible) {
      setError(eligibility.message);
      return false;
    }
    
    // Validate invoice data if needed
    if (needsInvoice) {
      const invoiceRequired = ['fiscalName', 'nif'];
      for (const field of invoiceRequired) {
        if (!invoiceData[field]) {
          setError(`Por favor, completa el campo de factura: ${field === 'fiscalName' ? 'Nombre fiscal' : 'NIF/CIF'}`);
          return false;
        }
      }
    }
    
    return true;
  };

  const handleCheckout = async () => {
    if (!promotionReviewReady) {
      setError(promotionReviewError || CART_PROMOTION_REVIEW_MESSAGE);
      return;
    }
    if (!validateForm()) return;
    
    setLoading(true);
    setError(null);
    setPriceMismatchWarning(null);
    
    try {
      const couponValidation = await revalidateDiscountForCheckout();
      if (!couponValidation.success) throw new Error(couponValidation.message);

      // Enviar evento de Started Checkout para carrito abandonado
      try {
        const cartItems = cart.map(item => ({
          id: item.id,
          sku: item.sku || '',
          name: item.name,
          image: item.image,
          price: getItemPrice(item),
          quantity: item.quantity,
          slug: item.slug || ''
        }));
        
        await fetch(`${import.meta.env.VITE_API_URL}/api/abandoned-cart/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: formData.email,
            customer_name: formData.name,
            items: cartItems,
            total: getCartTotal(),
            discount_code: appliedDiscount?.code || null
          })
        });
      } catch (abandonedCartErr) {
        console.log('Abandoned cart tracking error (non-blocking):', abandonedCartErr);
      }
      
      // Separate one-time purchases from subscriptions
      const oneTimePurchases = cart.filter(item => item.purchaseType === 'one-time');
      const subscriptions = cart.filter(item => item.purchaseType === 'subscription');
      
      // Prepare customer info with correct field names
      const customerInfo = {
        name: formData.name,
        email: formData.email,
        phone: formData.phone,
        address: formData.address,
        city: formData.city,
        postalCode: formData.postal_code,
        country: formData.country,
        notes: formData.notes,
        discountCode: appliedDiscount?.code || null,
        discountAmount: appliedDiscount ? getDiscountAmount() : 0,
        metaMarketingConsent: hasMarketingConsent(),
        needsInvoice: needsInvoice,
        invoiceData: needsInvoice ? invoiceData : null,
        locale: i18n.language?.substring(0, 2) || 'es'
      };
      
      // Process one-time purchases
      if (oneTimePurchases.length > 0) {
        // Calcular precio final con descuento por volumen
        const itemsWithFinalPrice = oneTimePurchases.map(item => ({
          ...item,
          finalPrice: getItemPrice(item)
        }));
        await createCheckoutSession(itemsWithFinalPrice, customerInfo);
        // The function will redirect to Stripe Checkout
      }
      
      // Process subscriptions (one at a time for now)
      if (subscriptions.length > 0) {
        const subscription = subscriptions[0]; // Process first subscription
        const subscriptionWithFinalPrice = {
          ...subscription,
          finalPrice: getItemPrice(subscription)
        };
        await createSubscriptionCheckout(subscriptionWithFinalPrice, customerInfo);
        // The function will redirect to Stripe Checkout
      }
      
    } catch (err) {
      console.error('Checkout error:', err);
      
      if (err.code === 'PRICE_MISMATCH' && err.priceUpdates) {
        // Actualizar los precios del carrito con los valores correctos de la DB
        updateItemPrices(err.priceUpdates);
        
        // Mostrar aviso amigable al usuario
        const productNames = err.priceUpdates.map(u => u.product).join(', ');
        setPriceMismatchWarning(
          `Los precios de algunos productos han cambiado (${productNames}). Tu carrito ha sido actualizado con los precios actuales. Por favor, revisa el total y continúa con tu compra.`
        );
        setError(null);
      } else {
        setError(err.message || 'Hubo un error al procesar tu pedido. Por favor, inténtalo de nuevo.');
      }
    } finally {
      setLoading(false);
    }
  };

  if (cart.length === 0) {
    return (
      <div className="min-h-screen py-16 bg-gray-50">
        <div className="container mx-auto px-4">
          <div className="max-w-2xl mx-auto text-center py-20">
            <ShoppingBag className="w-20 h-20 mx-auto text-gray-300 mb-6" />
            <h1 className="text-3xl font-bold text-primary mb-4">
              Tu carrito está vacío
            </h1>
            <p className="text-gray-600 mb-8">
              Añade productos a tu carrito para continuar con la compra
            </p>
            <button
              onClick={() => navigate('/tienda')}
              className="bg-primary text-white px-8 py-3 rounded-lg font-semibold hover:bg-primary/90 transition-colors"
            >
              Ver Productos
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen py-16 bg-gray-50">
      <div className="container mx-auto px-4">
        <h1 className="text-4xl font-bold text-primary mb-8 text-center">
          {t('checkout.title')}
        </h1>

        <p className="mx-auto mb-8 max-w-3xl rounded-lg border border-stone-300 bg-[#f5efe4] px-4 py-3 text-center text-sm text-[#1a1a1a]">
          {t('delivery.notice')}
        </p>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Checkout Form */}
          <div className="lg:col-span-2">
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-white rounded-lg shadow-md p-8"
            >
              {/* Shipping Information */}
              <div className="mb-8">
                <div className="flex items-center gap-3 mb-6">
                  <Truck className="w-6 h-6 text-primary" />
                  <h2 className="text-2xl font-bold text-primary">
                    {t('checkout.shipping_info')}
                  </h2>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="md:col-span-2">
                    <label className="block text-sm font-semibold text-primary mb-2">
                      {t('checkout.first_name')} *
                    </label>
                    <input
                      type="text"
                      name="name"
                      value={formData.name}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="Juan Pérez"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-semibold text-primary mb-2">
                      Email *
                    </label>
                    <input
                      type="email"
                      name="email"
                      value={formData.email}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="tu@email.com"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-semibold text-primary mb-2">
                      Teléfono *
                    </label>
                    <input
                      type="tel"
                      name="phone"
                      value={formData.phone}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="+34 600 000 000"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-sm font-semibold text-primary mb-2">
                      Dirección *
                    </label>
                    <input
                      type="text"
                      name="address"
                      value={formData.address}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="Calle, número, piso, puerta"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-semibold text-primary mb-2">
                      Ciudad *
                    </label>
                    <input
                      type="text"
                      name="city"
                      value={formData.city}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="Barcelona"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-semibold text-primary mb-2">
                      Código Postal *
                    </label>
                    <input
                      type="text"
                      name="postal_code"
                      value={formData.postal_code}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="08001"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-sm font-semibold text-primary mb-2">
                      País *
                    </label>
                    <select
                      name="country"
                      value={formData.country}
                      onChange={handleInputChange}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                    >
                      <option value="España">{t('checkout.spain')}</option>
                      <option value="Portugal">Portugal</option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-sm font-semibold text-primary mb-2">
                      {t('checkout.order_notes')}
                    </label>
                    <textarea
                      name="notes"
                      value={formData.notes}
                      onChange={handleInputChange}
                      rows="3"
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                      placeholder="Instrucciones especiales para la entrega..."
                    />
                  </div>

                  {/* Checkbox para factura */}
                  <div className="md:col-span-2 border-t-2 border-gray-200 pt-4">
                    <label className="flex items-center gap-3 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={needsInvoice}
                        onChange={(e) => setNeedsInvoice(e.target.checked)}
                        className="w-5 h-5 text-[#1a1a1a] border-gray-300 rounded focus:ring-[#1a1a1a]"
                      />
                      <span className="text-sm font-semibold text-primary">
                        ¿Necesitas factura?
                      </span>
                    </label>
                  </div>

                  {/* Campos de factura */}
                  {needsInvoice && (
                    <>
                      <div className="md:col-span-2 bg-[#f5efe4] border border-stone-300 rounded-lg p-4">
                        <p className="text-sm text-[#1a1a1a] font-medium mb-3">
                          Datos para la factura
                        </p>
                        
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <div className="md:col-span-2">
                            <label className="block text-sm font-semibold text-primary mb-2">
                              Nombre Fiscal / Razón Social *
                            </label>
                            <input
                              type="text"
                              name="fiscalName"
                              value={invoiceData.fiscalName}
                              onChange={handleInvoiceInputChange}
                              className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                              placeholder="Nombre completo o razón social"
                            />
                          </div>

                          <div className="md:col-span-2">
                            <label className="block text-sm font-semibold text-primary mb-2">
                              NIF/CIF *
                            </label>
                            <input
                              type="text"
                              name="nif"
                              value={invoiceData.nif}
                              onChange={handleInvoiceInputChange}
                              className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                              placeholder="12345678A o B12345678"
                            />
                          </div>

                          <div className="md:col-span-2">
                            <label className="block text-sm font-medium text-gray-700 mb-2">
                              Dirección Fiscal (opcional, si es diferente a la de envío)
                            </label>
                            <input
                              type="text"
                              name="fiscalAddress"
                              value={invoiceData.fiscalAddress}
                              onChange={handleInvoiceInputChange}
                              className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                              placeholder="Calle, número, piso, puerta"
                            />
                          </div>

                          <div>
                            <label className="block text-sm font-medium text-gray-700 mb-2">
                              Ciudad Fiscal
                            </label>
                            <input
                              type="text"
                              name="fiscalCity"
                              value={invoiceData.fiscalCity}
                              onChange={handleInvoiceInputChange}
                              className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                              placeholder="Ciudad"
                            />
                          </div>

                          <div>
                            <label className="block text-sm font-medium text-gray-700 mb-2">
                              Código Postal Fiscal
                            </label>
                            <input
                              type="text"
                              name="fiscalPostalCode"
                              value={invoiceData.fiscalPostalCode}
                              onChange={handleInvoiceInputChange}
                              className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:outline-none focus:border-[#1a1a1a]"
                              placeholder="08001"
                            />
                          </div>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {error && (
                <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
                  {error}
                </div>
              )}

              {priceMismatchWarning && (
                <div className="mb-6 p-4 bg-amber-50 border border-amber-300 rounded-lg text-amber-800">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                    <div>
                      <p className="font-semibold">{t('checkout.price_mismatch_warning', { defaultValue: 'Precios actualizados' }).split('.')[0]}</p>
                      <p className="text-sm mt-1">{priceMismatchWarning}</p>
                    </div>
                  </div>
                </div>
              )}
            </motion.div>
          </div>

          {/* Order Summary */}
          <div className="lg:col-span-1">
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1 }}
              className="bg-white rounded-lg shadow-md p-6 sticky top-8"
            >
              <div className="flex items-center gap-3 mb-6">
                <Package className="w-6 h-6 text-primary" />
                <h2 className="text-2xl font-bold text-primary">
                  {t('checkout.order_summary')}
                </h2>
              </div>

              <div className="space-y-4 mb-6">
                {cart.map((item, index) => (
                  <div key={index} className="flex justify-between items-start gap-3 pb-4 border-b border-gray-200">
                    <div className="min-w-0 flex-1">
                      <h3 className="whitespace-normal break-words font-semibold text-primary text-sm">
                        {item.name}
                      </h3>
                      <p className="text-xs text-gray-600">
                        {isReservationSale(item) ? 'Reserva · cosecha 2026/27' : item.purchaseType === 'subscription' ? t('product_detail.subscription') : t('product_detail.one_time')}
                      </p>
                      <p className="text-xs text-gray-500">
                        {t('cart.quantity')}: {item.quantity}
                      </p>
                      {item.inPromotion === true && <p className="text-xs text-gray-600">En promoción</p>}
                      {getIndependentPackIdentity(item) && <p className="text-xs text-gray-600">{item.quantity} pack(s) completo(s) · {getIndependentPackIdentity(item).units} unidades por pack</p>}
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-bold text-price">
                        {formatEuro(getItemPrice(item) * item.quantity)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>

              {couponMessage && <p role="alert" className="mb-4 text-sm text-primary">{couponMessage}</p>}
              {!promotionReviewReady && <div role="status" className="mb-4 text-sm text-primary"><p>{promotionReviewError || 'Comprobando el estado de los productos antes del pago…'}</p>{promotionReviewError && <button type="button" onClick={retryPromotionReview} className="mt-2 underline underline-offset-4">Volver a comprobar</button>}</div>}
              <div className="space-y-2 mb-6 pt-4 border-t-2 border-gray-200">
                <div className="flex justify-between text-gray-700">
                  <span>{t('cart.subtotal')}</span>
                  <span>{formatEuro(appliedDiscount ? getCartTotal() + getDiscountAmount() : getCartTotal())}</span>
                </div>
                {appliedDiscount && getDiscountAmount() > 0 && (
                  <div className="flex justify-between font-medium text-[#1a1a1a]">
                    <span>{t('checkout.discount_code')} {appliedDiscount.code}</span>
                    <span>-{formatEuro(getDiscountAmount())}</span>
                  </div>
                )}
                <div className="flex justify-between text-gray-700">
                  <span>{t('cart.shipping')}</span>
                  <span className="font-semibold text-[#1a1a1a]">{t('cart.shipping_free').toUpperCase()}</span>
                </div>
                <div className="flex justify-between text-xl font-bold text-primary pt-2 border-t border-gray-200">
                  <span>{t('cart.total')}</span>
                  <span className="text-price">{formatEuro(getCartTotal())}</span>
                </div>
              </div>

              {couponError && couponError !== couponMessage && <p role="alert" className="mb-3 text-sm text-[#1a1a1a]">{couponError}</p>}
              {canValidateCouponForCart(cart) && !appliedDiscount && (
                <div className="mb-6">
                  <label htmlFor="checkout-coupon" className="mb-2 block text-sm font-medium text-[#1a1a1a]">¿Tienes un código?</label>
                  <div className="flex gap-2">
                    <input
                      id="checkout-coupon"
                      type="text"
                      value={codeInput}
                      onChange={(event) => setCodeInput(event.target.value.toUpperCase())}
                      placeholder="Introduce tu código"
                      disabled={loading || validatingCoupon}
                      className="min-w-0 flex-1 rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm outline-none focus:border-[#1a1a1a] focus:ring-2 focus:ring-black/10"
                    />
                    <button type="button" onClick={applyCode} disabled={loading || validatingCoupon} className="rounded-lg border border-[#1a1a1a] px-3 py-2 text-sm font-semibold text-[#1a1a1a] disabled:opacity-50">
                      {t('checkout.apply')}
                    </button>
                  </div>
                  {!couponError && codeMessage && <p role="status" className="mt-2 text-sm text-[#1a1a1a]">{codeMessage}</p>}
                </div>
              )}
              {appliedDiscount && (
                <button type="button" onClick={() => { removeDiscountCode(); setCodeMessage(''); }} disabled={loading || validatingCoupon} className="mb-4 text-sm text-[#1a1a1a] underline underline-offset-2">
                  {t('cart.remove')} {appliedDiscount.code}
                </button>
              )}

              <button
                onClick={handleCheckout}
                disabled={loading || validatingCoupon || !promotionReviewReady}
                className="w-full bg-primary text-white py-4 rounded-lg font-semibold hover:bg-primary/90 transition-all shadow-lg hover:shadow-xl transform hover:scale-[1.02] disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {loading ? (
                  <>
                    <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
                    {t('checkout.processing')}
                  </>
                ) : (
                  <>
                    <CreditCard className="w-5 h-5" />
                    {t('checkout.pay_now')}
                  </>
                )}
              </button>

              <p className="text-xs text-gray-500 text-center mt-4">
                {t('checkout.secure_payment')}
              </p>
            </motion.div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Checkout;
