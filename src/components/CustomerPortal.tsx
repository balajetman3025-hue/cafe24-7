import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  CreditCard,
  Heart,
  Home,
  MapPin,
  Minus,
  Navigation,
  Package,
  Phone,
  Plus,
  Search,
  ShoppingBag,
  Star,
  Store,
  Tag,
  Trash2,
  Truck,
  User as UserIcon,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext.tsx';
import { apiRequest, parseJsonArray } from '../lib/api.ts';
import type { Category, Coupon, CustomerAddress, Order, Product, Shop } from '../types.ts';
import { HyperlocalMap } from './HyperlocalMap.tsx';
import { ResilientImage } from './ResilientImage.tsx';

type CustomerTab = 'home' | 'shops' | 'offers' | 'orders' | 'profile';

interface PaymentRecord {
  id: string;
  order_code: string;
  shop_name: string;
  amount: number;
  method: string;
  status: string;
  transaction_ref: string;
  created_at: string;
}

const ORDER_STEPS = [
  { key: 'placed', label: 'Order placed' },
  { key: 'accepted', label: 'Shop accepted' },
  { key: 'preparing', label: 'Preparing order' },
  { key: 'ready_for_pickup', label: 'Ready for pickup' },
  { key: 'driver_assigned', label: 'Driver assigned' },
  { key: 'picked_up', label: 'Picked up' },
  { key: 'out_for_delivery', label: 'Out for delivery' },
  { key: 'delivered', label: 'Delivered' },
];

function getStepIndex(status: string): number {
  if (status === 'reached_shop') return 4;
  if (status === 'reached_customer') return 6;
  const idx = ORDER_STEPS.findIndex((s) => s.key === status);
  return idx >= 0 ? idx : 0;
}

export function CustomerPortal({ onOpenPortalModal }: { onOpenPortalModal: () => void }) {
  const {
    user,
    cart,
    addToCart,
    updateCartQty,
    clearCart,
    cartShopId,
    cartSubtotal,
    cartCount,
    customerLocation,
    setCustomerLocation,
    pushToast,
    realtimeVersion,
    refreshProfile,
  } = useApp();

  const [tab, setTab] = useState<CustomerTab>('home');
  const [categories, setCategories] = useState<Category[]>([]);
  const [shops, setShops] = useState<Shop[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [selectedShop, setSelectedShop] = useState<Shop | null>(null);
  const [shopDetailProducts, setShopDetailProducts] = useState<Product[]>([]);
  const [shopDetailCoupons, setShopDetailCoupons] = useState<Coupon[]>([]);
  const [shopReviews, setShopReviews] = useState<Array<{ id: string; customer_name: string; rating: number; comment: string; created_at: string }>>([]);

  const [myCoupons, setMyCoupons] = useState<Coupon[]>([]);
  const [myOrders, setMyOrders] = useState<Order[]>([]);
  const [activeTrackOrderId, setActiveTrackOrderId] = useState<string | null>(null);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [wishlist, setWishlist] = useState<Product[]>([]);
  const [paymentHistory, setPaymentHistory] = useState<PaymentRecord[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('all');
  const [distributionMode, setDistributionMode] = useState<'grouped' | 'flat'>('grouped');
  const [shopCategoryFilter, setShopCategoryFilter] = useState('all');
  const [selectedVariants, setSelectedVariants] = useState<Record<string, string>>({});
  const [loadingCatalog, setLoadingCatalog] = useState(true);

  // Cart & Checkout Drawer
  const [cartOpen, setCartOpen] = useState(false);
  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<{ coupon: Coupon; discount_amount: number } | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'cod' | 'upi' | 'razorpay'>('upi');
  const [upiId, setUpiId] = useState('rahul@okaxis');
  const [checkoutBusy, setCheckoutBusy] = useState(false);

  // Address Modal
  const [addressModalOpen, setAddressModalOpen] = useState(false);
  const [newAddrLabel, setNewAddrLabel] = useState('Home');
  const [newAddrLine, setNewAddrLine] = useState('');
  const [newAddrLandmark, setNewAddrLandmark] = useState('');
  const [newAddrLat, setNewAddrLat] = useState(12.9784);
  const [newAddrLng, setNewAddrLng] = useState(77.6408);

  // Profile Form & Support
  const [profileTab, setProfileTab] = useState<'info' | 'addresses' | 'wishlist' | 'payments' | 'support'>('info');
  const [editName, setEditName] = useState(user?.name || '');
  const [editPhone, setEditPhone] = useState(user?.phone || '');
  const [supportSubject, setSupportSubject] = useState('');
  const [supportMsg, setSupportMsg] = useState('');
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewComment, setReviewComment] = useState('');

  useEffect(() => {
    if (user) {
      setEditName(user.name);
      setEditPhone(user.phone?.startsWith('pending_') ? '' : user.phone || '');
    }
  }, [user]);

  const loadDiscovery = useCallback(async () => {
    setLoadingCatalog(true);
    try {
      const [catRes, shopRes, prodRes] = await Promise.all([
        apiRequest<{ categories: Category[] }>('/categories'),
        apiRequest<{ shops: Shop[] }>(
          `/shops?lat=${customerLocation.lat}&lng=${customerLocation.lng}&search=${encodeURIComponent(searchQuery)}`
        ),
        apiRequest<{ products: Product[] }>(
          `/products?lat=${customerLocation.lat}&lng=${customerLocation.lng}&category=${encodeURIComponent(
            activeCategory
          )}&search=${encodeURIComponent(searchQuery)}`
        ),
      ]);
      setCategories(catRes.categories);
      setShops(shopRes.shops);
      setProducts(prodRes.products);
    } catch (err) {
      pushToast('Catalog load issue', err instanceof Error ? err.message : 'Unable to fetch shops', 'error');
    } finally {
      setLoadingCatalog(false);
    }
  }, [customerLocation.lat, customerLocation.lng, searchQuery, activeCategory, pushToast]);

  const loadCustomerData = useCallback(async () => {
    if (!user || (user.role !== 'customer' && user.role !== 'shop_owner')) return;
    try {
      const [cpnRes, ordRes, addrRes, wishRes, payRes] = await Promise.all([
        apiRequest<{ coupons: Coupon[] }>('/coupons/my'),
        apiRequest<{ orders: Order[] }>('/orders/my'),
        apiRequest<{ addresses: CustomerAddress[] }>('/addresses'),
        apiRequest<{ wishlist: Product[] }>('/wishlist'),
        apiRequest<{ payments: PaymentRecord[] }>('/payments/history'),
      ]);
      setMyCoupons(cpnRes.coupons);
      setMyOrders(ordRes.orders);
      setAddresses(addrRes.addresses);
      setWishlist(wishRes.wishlist);
      setPaymentHistory(payRes.payments);
      if (!activeTrackOrderId && ordRes.orders.length > 0) {
        setActiveTrackOrderId(ordRes.orders[0].id);
      }
    } catch {
      // Ignore transient auth gaps
    }
  }, [user, activeTrackOrderId]);

  useEffect(() => {
    loadDiscovery();
  }, [loadDiscovery, realtimeVersion]);

  useEffect(() => {
    loadCustomerData();
  }, [loadCustomerData, realtimeVersion]);

  useEffect(() => {
    if (!selectedShop?.id || realtimeVersion === 0) return;
    apiRequest<{
      shop: Shop;
      products: Product[];
      coupons: Coupon[];
      reviews: Array<{ id: string; customer_name: string; rating: number; comment: string; created_at: string }>;
    }>(`/shops/${selectedShop.id}`)
      .then((res) => {
        setSelectedShop(res.shop);
        setShopDetailProducts(res.products);
        setShopDetailCoupons(res.coupons);
        setShopReviews(res.reviews);
      })
      .catch(() => {
        // Ignore transient refresh errors
      });
  }, [realtimeVersion, selectedShop?.id]);

  const openShopDetail = async (shop: Shop) => {
    try {
      const res = await apiRequest<{
        shop: Shop;
        products: Product[];
        coupons: Coupon[];
        reviews: Array<{ id: string; customer_name: string; rating: number; comment: string; created_at: string }>;
      }>(`/shops/${shop.id}`);
      setSelectedShop(res.shop);
      setShopDetailProducts(res.products);
      setShopDetailCoupons(res.coupons);
      setShopReviews(res.reviews);
      setShopCategoryFilter('all');
      setTab('shops');
    } catch (err) {
      pushToast('Unable to open shop', err instanceof Error ? err.message : 'Try again', 'error');
    }
  };

  const handleToggleWishlist = async (productId: string) => {
    if (!user || (user.role !== 'customer' && user.role !== 'shop_owner')) {
      onOpenPortalModal();
      return;
    }
    try {
      const res = await apiRequest<{ wishlisted: boolean }>('/wishlist/toggle', {
        method: 'POST',
        body: JSON.stringify({ product_id: productId }),
      });
      pushToast(res.wishlisted ? 'Saved to wishlist' : 'Removed from wishlist', undefined, 'success');
      loadCustomerData();
    } catch (err) {
      pushToast('Wishlist error', err instanceof Error ? err.message : 'Failed', 'error');
    }
  };

  const handleDetectGps = () => {
    if (!navigator.geolocation) {
      pushToast('GPS unavailable', 'Your browser does not support geolocation.', 'error');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCustomerLocation({
          label: 'Current GPS',
          address: `Detected Coordinates (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)})`,
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        });
        pushToast('Location updated', 'Showing shops that deliver to your GPS coordinates.', 'success');
      },
      () => {
        pushToast('Location permission denied', 'Using Indiranagar neighborhood coordinates.', 'info');
      }
    );
  };

  // Validate coupon against backend whenever cart changes or user clicks Apply
  const handleApplyCoupon = async (codeOverride?: string) => {
    const code = (codeOverride || couponInput).trim().toUpperCase();
    if (!code || !cartShopId) return;
    if (!user || (user.role !== 'customer' && user.role !== 'shop_owner')) {
      onOpenPortalModal();
      return;
    }
    try {
      const res = await apiRequest<{ valid: boolean; coupon: Coupon; discount_amount: number }>('/coupons/validate', {
        method: 'POST',
        body: JSON.stringify({ code, shop_id: cartShopId, subtotal: cartSubtotal }),
      });
      setAppliedCoupon({ coupon: res.coupon, discount_amount: res.discount_amount });
      setCouponInput(res.coupon.code);
      pushToast(`Coupon ${res.coupon.code} applied`, `You save ₹${res.discount_amount} on this order!`, 'success');
    } catch (err) {
      setAppliedCoupon(null);
      pushToast('Coupon invalid', err instanceof Error ? err.message : 'Cannot apply coupon', 'error');
    }
  };

  useEffect(() => {
    if (!appliedCoupon || !cartShopId) return;
    if (appliedCoupon.coupon.shop_id !== cartShopId || cartSubtotal < appliedCoupon.coupon.min_order_value) {
      setAppliedCoupon(null);
    }
  }, [cartSubtotal, cartShopId, appliedCoupon]);

  const deliveryFee = cartSubtotal === 0 ? 0 : cartSubtotal >= 299 ? 0 : 25;
  const discountAmount = appliedCoupon ? appliedCoupon.discount_amount : 0;
  const taxAmount = Math.round(Math.max(0, cartSubtotal - discountAmount) * 0.05 * 100) / 100;
  const finalPayable = Math.max(0, Math.round((cartSubtotal - discountAmount + deliveryFee + taxAmount) * 100) / 100);

  const handleCheckout = async () => {
    if (!user || (user.role !== 'customer' && user.role !== 'shop_owner')) {
      onOpenPortalModal();
      return;
    }
    if (cart.length === 0 || !cartShopId) return;
    if (paymentMethod === 'upi' && !upiId.includes('@')) {
      pushToast('Invalid UPI ID', 'Please enter a valid UPI ID (e.g., name@okaxis).', 'error');
      return;
    }

    setCheckoutBusy(true);
    try {
      let paymentRef = '';
      if (paymentMethod === 'razorpay') {
        const rzp = await apiRequest<{ razorpay_order_id: string }>('/payments/razorpay-order', {
          method: 'POST',
          body: JSON.stringify({ amount: finalPayable }),
        });
        paymentRef = rzp.razorpay_order_id;
      } else if (paymentMethod === 'upi') {
        paymentRef = `upi_${upiId}_${Date.now().toString().slice(-5)}`;
      }

      const res = await apiRequest<{ order: Order }>('/orders', {
        method: 'POST',
        body: JSON.stringify({
          shop_id: cartShopId,
          items: cart.map((i) => ({
            product_id: i.product.id,
            quantity: i.quantity,
            variant: i.variant,
          })),
          coupon_code: appliedCoupon ? appliedCoupon.coupon.code : '',
          payment_method: paymentMethod,
          payment_ref: paymentRef,
          delivery_address: customerLocation.address,
          delivery_lat: customerLocation.lat,
          delivery_lng: customerLocation.lng,
          customer_phone: user.phone?.startsWith('pending_') ? '' : user.phone,
        }),
      });

      clearCart();
      setAppliedCoupon(null);
      setCouponInput('');
      setCartOpen(false);
      setActiveTrackOrderId(res.order.id);
      setTab('orders');
      pushToast(`Order ${res.order.order_code} placed!`, 'Shop owner notified in real time.', 'success');
      loadCustomerData();
      loadDiscovery();
    } catch (err) {
      pushToast('Checkout failed', err instanceof Error ? err.message : 'Unable to place order', 'error');
    } finally {
      setCheckoutBusy(false);
    }
  };

  const handleSaveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ address: CustomerAddress }>('/addresses', {
        method: 'POST',
        body: JSON.stringify({
          label: newAddrLabel,
          address_line: newAddrLine,
          landmark: newAddrLandmark,
          lat: newAddrLat,
          lng: newAddrLng,
          is_default: true,
        }),
      });
      setCustomerLocation({
        label: res.address.label,
        address: res.address.address_line,
        lat: res.address.lat,
        lng: res.address.lng,
      });
      setAddressModalOpen(false);
      setNewAddrLine('');
      setNewAddrLandmark('');
      loadCustomerData();
      pushToast('Address saved', 'Delivery location updated.', 'success');
    } catch (err) {
      pushToast('Error saving address', err instanceof Error ? err.message : 'Failed', 'error');
    }
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: editName, phone: editPhone }),
      });
      await refreshProfile();
      pushToast('Profile updated', undefined, 'success');
    } catch (err) {
      pushToast('Update failed', err instanceof Error ? err.message : 'Error', 'error');
    }
  };

  const handleSubmitReview = async (orderId: string) => {
    try {
      await apiRequest(`/orders/${orderId}/review`, {
        method: 'POST',
        body: JSON.stringify({ rating: reviewRating, comment: reviewComment }),
      });
      setReviewComment('');
      pushToast('Thank you for your review!', undefined, 'success');
      loadDiscovery();
    } catch (err) {
      pushToast('Review error', err instanceof Error ? err.message : 'Unable to submit review', 'error');
    }
  };

  const wishlistIds = useMemo(() => new Set(wishlist.map((w) => w.id)), [wishlist]);
  const personalizedCoupons = useMemo(() => myCoupons.filter((c) => c.type === 'personalized'), [myCoupons]);

  const categoryDistribution = useMemo(() => {
    const total = products.length;
    return categories.map((cat) => {
      const catProducts = products.filter((p) => p.category_id === cat.id || p.category_slug === cat.slug);
      const count = activeCategory === 'all' && !searchQuery ? catProducts.length : cat.product_count ?? catProducts.length;
      const sharePct = total > 0 ? Math.round((catProducts.length / total) * 100) : 0;
      return {
        category: cat,
        items: catProducts,
        count,
        sharePct,
      };
    });
  }, [categories, products, activeCategory, searchQuery]);

  const shopCategoryGroups = useMemo(() => {
    const map = new Map<string, { name: string; slug: string; items: Product[] }>();
    for (const p of shopDetailProducts) {
      const slug = p.category_slug || 'other';
      const name = p.category_name || 'Other';
      if (!map.has(slug)) {
        map.set(slug, { name, slug, items: [] });
      }
      map.get(slug)!.items.push(p);
    }
    return Array.from(map.values());
  }, [shopDetailProducts]);
  const shopCartCoupons = useMemo(
    () => myCoupons.filter((c) => c.shop_id === cartShopId),
    [myCoupons, cartShopId]
  );
  const trackedOrder = useMemo(
    () => myOrders.find((o) => o.id === activeTrackOrderId) || myOrders[0] || null,
    [myOrders, activeTrackOrderId]
  );

  const renderProductCard = (product: Product) => {
    const images = parseJsonArray(product.images_json);
    const variants = parseJsonArray(product.variants_json, ['Standard']);
    const chosenVariant = selectedVariants[product.id] || variants[0];
    const inCart = cart.find((i) => i.product.id === product.id && i.variant === chosenVariant);
    const discountPct =
      product.original_price > product.selling_price
        ? Math.round(((product.original_price - product.selling_price) / product.original_price) * 100)
        : 0;
    const isWishlisted = wishlistIds.has(product.id);

    return (
      <div
        key={product.id}
        className="group bg-white rounded-2xl border border-zinc-200/90 hover:border-violet-300 hover:shadow-md transition-all duration-200 flex flex-col overflow-hidden"
      >
        <div className="relative aspect-[4/3] bg-[#F4F2F9] overflow-hidden">
          <ResilientImage
            src={images[0]}
            alt={product.name}
            fallbackLabel={product.name}
            className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
          />
          <button
            type="button"
            onClick={() => handleToggleWishlist(product.id)}
            aria-label={isWishlisted ? 'Remove from wishlist' : 'Save to wishlist'}
            className="absolute top-2.5 right-2.5 w-9 h-9 rounded-full bg-white/90 backdrop-blur-sm flex items-center justify-center text-zinc-600 hover:text-rose-600 shadow-sm"
          >
            <Heart className={`w-4 h-4 ${isWishlisted ? 'fill-rose-500 text-rose-500' : ''}`} />
          </button>
        </div>

        <div className="p-4 flex-1 flex flex-col justify-between gap-3">
          <div>
            <div className="text-[11px] font-medium text-zinc-500 flex items-center gap-1.5 mb-1">
              <span className="truncate">{product.shop_name || 'Local Store'}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-violet-700 shrink-0">{product.shop_eta_mins || 12}m</span>
            </div>
            <h3 className="text-sm font-semibold text-zinc-900 line-clamp-2 leading-snug">{product.name}</h3>
            {variants.length > 1 ? (
              <select
                value={chosenVariant}
                onChange={(e) => setSelectedVariants((prev) => ({ ...prev, [product.id]: e.target.value }))}
                className="mt-2 w-full text-xs bg-[#F4F2F9] border border-violet-200/70 rounded-lg px-2.5 py-1.5 text-zinc-700 focus:outline-none focus:border-violet-600"
              >
                {variants.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            ) : (
              <div className="mt-1.5 text-xs text-zinc-500">{chosenVariant}</div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-zinc-100">
            <div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-base font-bold font-mono tabular-nums text-zinc-950">
                  ₹{product.selling_price}
                </span>
                {product.original_price > product.selling_price && (
                  <span className="text-xs font-mono tabular-nums text-zinc-400 line-through">
                    ₹{product.original_price}
                  </span>
                )}
              </div>
              {discountPct > 0 && (
                <div className="text-[11px] font-semibold text-violet-700">{discountPct}% off</div>
              )}
            </div>

            {product.stock_qty <= 0 || !product.is_available ? (
              <span className="text-xs font-medium text-zinc-400">Out of stock</span>
            ) : inCart ? (
              <div className="flex items-center bg-violet-800 text-white rounded-xl overflow-hidden shadow-sm">
                <button
                  type="button"
                  onClick={() => updateCartQty(product.id, chosenVariant, -1)}
                  className="w-8 h-9 flex items-center justify-center hover:bg-violet-900"
                  aria-label="Decrease quantity"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <span className="w-6 text-center text-xs font-mono font-bold tabular-nums">{inCart.quantity}</span>
                <button
                  type="button"
                  onClick={() => updateCartQty(product.id, chosenVariant, 1)}
                  className="w-8 h-9 flex items-center justify-center hover:bg-violet-900"
                  aria-label="Increase quantity"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => addToCart(product, chosenVariant)}
                className="px-4 py-2 rounded-xl border border-violet-700 text-violet-800 hover:bg-violet-800 hover:text-white text-xs font-bold transition-colors whitespace-nowrap"
              >
                Add
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen pb-20 md:pb-12">
      {/* Zone 1 / 2 / 3 Clean Customer Header */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-zinc-200/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => {
              setSelectedShop(null);
              setTab('home');
            }}
            className="inline-flex items-center gap-2.5 text-xl font-extrabold tracking-tight text-violet-950 whitespace-nowrap shrink-0"
          >
            <img src="/cafe247-icon.png" alt="Cafe 24/7" className="w-8 h-8 rounded-lg object-cover shadow-xs" />
            <span>Cafe 24/7</span>
          </button>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-zinc-600">
            {[
              { id: 'home', label: 'Home' },
              { id: 'shops', label: 'Nearby Shops' },
              { id: 'offers', label: 'Offers' },
              { id: 'orders', label: 'Track Orders' },
              { id: 'profile', label: 'Profile' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id !== 'shops') setSelectedShop(null);
                  setTab(item.id as CustomerTab);
                }}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors ${
                  tab === item.id
                    ? 'border-violet-800 text-violet-950 font-semibold'
                    : 'border-transparent hover:text-zinc-900'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setCartOpen(true)}
              className="px-4 py-2 rounded-xl bg-violet-800 hover:bg-violet-900 text-white text-xs font-semibold flex items-center gap-2 whitespace-nowrap shrink-0 transition-colors"
            >
              <ShoppingBag className="w-4 h-4" />
              <span>Bag</span>
              <span className="font-mono tabular-nums">({cartCount})</span>
            </button>
          </div>
        </div>
      </header>

      {/* Location & Instant Search Sub-toolbar */}
      <div className="bg-white border-b border-zinc-200/70">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => setAddressModalOpen(true)}
            className="flex items-center gap-2 text-left text-xs text-zinc-700 hover:text-violet-900 py-1.5 min-w-0"
          >
            <MapPin className="w-4 h-4 text-violet-700 shrink-0" />
            <div className="truncate">
              <span className="font-bold text-zinc-900">Delivering in 11 mins</span>
              <span className="mx-1.5 text-zinc-400">·</span>
              <span className="text-zinc-600">{customerLocation.address}</span>
            </div>
            <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          </button>

          <div className="relative sm:w-80">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-2.5" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search avocados, milk, shops..."
              className="w-full pl-9 pr-4 py-2 text-sm bg-[#F4F2F9] border border-transparent focus:border-violet-400 focus:bg-white rounded-xl focus:outline-none transition-colors"
            />
          </div>
        </div>
      </div>

      {/* Main Content Container */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-10">
        {tab === 'home' && (
          <>
            {/* Hero Campaign Split */}
            <section className="rounded-3xl bg-gradient-to-br from-violet-950 via-purple-900 to-violet-800 text-white overflow-hidden">
              <div className="grid grid-cols-1 lg:grid-cols-12 items-stretch">
                <div className="lg:col-span-7 p-6 sm:p-10 flex flex-col justify-between gap-6">
                  <div className="space-y-4">
                    <div className="text-xs font-medium text-violet-200 tracking-wide">
                      Hyperlocal Neighborhood Marketplace · Live Driver GPS
                    </div>
                    <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold leading-[1.1] text-balance">
                      Fresh local groceries delivered in 11 minutes
                    </h1>
                    <p className="text-sm sm:text-base text-violet-100/90 max-w-xl leading-relaxed">
                      Order straight from trusted neighborhood stores around {customerLocation.label}. Real-time prep,
                      verified delivery photos, and personalized store discounts.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <button
                      type="button"
                      onClick={() => setTab('shops')}
                      className="px-6 py-3 rounded-xl bg-white text-violet-950 font-bold text-sm hover:bg-violet-50 transition-colors"
                    >
                      Browse Nearby Shops
                    </button>
                    {personalizedCoupons.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setTab('offers')}
                        className="px-4 py-3 rounded-xl border border-violet-400/50 text-white text-xs font-semibold hover:bg-white/10 transition-colors"
                      >
                        {personalizedCoupons[0].code}: {personalizedCoupons[0].discount_percent}% OFF unlocked for{' '}
                        {user?.name.split(' ')[0]}
                      </button>
                    )}
                  </div>
                </div>

                <div className="lg:col-span-5 min-h-[220px] lg:min-h-[320px]">
                  <ResilientImage
                    src="/src/assets/images/hero_hyperlocal_groceries_1795780228827.jpg"
                    alt="Fresh organic produce and artisan bread packed for instant delivery"
                    className="w-full h-full object-cover"
                  />
                </div>
              </div>
            </section>

            {/* Personalized Offers Banner Strip (if customer has exclusive coupons) */}
            {personalizedCoupons.length > 0 && (
              <section className="rounded-2xl bg-[#F4F2F9] border border-violet-200/80 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-violet-800">
                    Personalized Store Offer for {user?.name}
                  </div>
                  <div className="text-base font-bold text-zinc-950">
                    Code <span className="font-mono text-violet-900">{personalizedCoupons[0].code}</span> —{' '}
                    {personalizedCoupons[0].discount_percent}% OFF up to ₹{personalizedCoupons[0].max_discount} at{' '}
                    {personalizedCoupons[0].shop_name}
                  </div>
                  <div className="text-xs text-zinc-600">
                    Valid on orders above ₹{personalizedCoupons[0].min_order_value} · Expires{' '}
                    {personalizedCoupons[0].expiry_date}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setCouponInput(personalizedCoupons[0].code);
                    setTab('offers');
                  }}
                  className="px-5 py-2.5 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900 whitespace-nowrap shrink-0"
                >
                  View My Offers
                </button>
              </section>
            )}

            {/* Nearby Shops Section */}
            <section className="space-y-4">
              <div className="flex items-end justify-between gap-4">
                <div>
                  <h2 className="text-xl font-bold text-zinc-950">Nearby Registered Shops</h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Delivering to {customerLocation.label} within store radius
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setTab('shops')}
                  className="text-xs font-semibold text-violet-800 hover:underline whitespace-nowrap"
                >
                  See all shops
                </button>
              </div>

              {shops.length === 0 && !loadingCatalog ? (
                <div className="rounded-2xl border border-zinc-200 bg-white p-8 text-center">
                  <Store className="w-8 h-8 text-zinc-400 mx-auto mb-2" />
                  <p className="text-sm font-semibold text-zinc-800">No shops deliver to these coordinates yet</p>
                  <p className="text-xs text-zinc-500 mt-1">Try switching to Indiranagar or Residency Road.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {shops.map((shop) => (
                    <button
                      key={shop.id}
                      type="button"
                      onClick={() => openShopDetail(shop)}
                      className="text-left bg-white rounded-2xl border border-zinc-200 hover:border-violet-400 hover:shadow-md transition-all overflow-hidden flex flex-col sm:flex-row items-stretch"
                    >
                      <div className="sm:w-44 aspect-[4/3] sm:aspect-auto shrink-0 bg-[#F4F2F9]">
                        <ResilientImage
                          src={shop.image_url}
                          alt={shop.name}
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <div className="p-5 flex-1 flex flex-col justify-between gap-2">
                        <div>
                          <div className="flex items-center justify-between gap-2 text-xs text-zinc-500 mb-1">
                            <span>{shop.category}</span>
                            <span className={shop.is_open ? 'text-emerald-700 font-semibold' : 'text-rose-600 font-semibold'}>
                              {shop.is_open ? 'Open now' : 'Closed'}
                            </span>
                          </div>
                          <h3 className="text-base font-bold text-zinc-950">{shop.name}</h3>
                          <p className="text-xs text-zinc-500 mt-1 line-clamp-1">{shop.address}</p>
                        </div>
                        <div className="flex items-center gap-3 text-xs text-zinc-700 pt-2 border-t border-zinc-100 font-mono tabular-nums">
                          <span className="inline-flex items-center gap-1 font-semibold text-zinc-900">
                            <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                            {shop.rating}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="text-violet-800 font-semibold">{shop.eta_mins} mins</span>
                          <span aria-hidden="true">·</span>
                          <span>{shop.distance_km} km</span>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Category-Wise Distribution Overview */}
            <section className="space-y-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-950">Browse by Category Distribution</h2>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Live catalog breakdown across {categories.length} neighborhood categories
                  </p>
                </div>
                {activeCategory !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setActiveCategory('all')}
                    className="text-xs font-semibold text-violet-800 hover:underline"
                  >
                    Show all categories
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
                {categories.map((cat) => {
                  const isSelected = activeCategory === cat.slug;
                  const count = cat.product_count ?? 0;
                  const totalCatProducts = categories.reduce((acc, c) => acc + (c.product_count ?? 0), 0);
                  const pct = totalCatProducts > 0 ? Math.round((count / totalCatProducts) * 100) : 0;

                  return (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setActiveCategory(isSelected ? 'all' : cat.slug)}
                      className={`text-left p-4 rounded-2xl border transition-all flex flex-col justify-between gap-3 ${
                        isSelected
                          ? 'bg-violet-800 text-white border-violet-800 shadow-sm'
                          : 'bg-white text-zinc-900 border-zinc-200 hover:border-violet-400'
                      }`}
                    >
                      <div>
                        <div className="text-sm font-bold leading-snug">{cat.name}</div>
                        <div
                          className={`text-xs font-mono tabular-nums mt-1 ${
                            isSelected ? 'text-violet-100' : 'text-zinc-500'
                          }`}
                        >
                          {count} {count === 1 ? 'item' : 'items'} · {pct}%
                        </div>
                      </div>
                      <div className={`w-full h-1.5 rounded-full overflow-hidden ${isSelected ? 'bg-violet-950/50' : 'bg-[#F4F2F9]'}`}>
                        <div
                          className={`h-full rounded-full ${isSelected ? 'bg-white' : 'bg-violet-700'}`}
                          style={{ width: `${Math.max(pct, count > 0 ? 10 : 0)}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Popular & Recommended Products Section (Category-Wise Grouped or Flat) */}
            <section className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-zinc-950">
                    {activeCategory === 'all'
                      ? 'Category-Wise Product Catalog'
                      : categories.find((c) => c.slug === activeCategory)?.name || 'Filtered Products'}
                  </h2>
                  <p className="text-xs text-zinc-500 mt-0.5">Live neighborhood stock updated atomically on checkout</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {activeCategory === 'all' && (
                    <div className="flex items-center gap-1 p-1 bg-[#F4F2F9] rounded-xl">
                      <button
                        type="button"
                        onClick={() => setDistributionMode('grouped')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap ${
                          distributionMode === 'grouped' ? 'bg-white text-violet-950 shadow-sm' : 'text-zinc-600'
                        }`}
                      >
                        By Category
                      </button>
                      <button
                        type="button"
                        onClick={() => setDistributionMode('flat')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap ${
                          distributionMode === 'flat' ? 'bg-white text-violet-950 shadow-sm' : 'text-zinc-600'
                        }`}
                      >
                        All Grid
                      </button>
                    </div>
                  )}

                  {/* Interactive Category Filter Buttons */}
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                    <button
                      type="button"
                      onClick={() => setActiveCategory('all')}
                      className={`px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
                        activeCategory === 'all'
                          ? 'bg-violet-800 text-white'
                          : 'bg-white border border-zinc-200 text-zinc-700 hover:border-violet-300'
                      }`}
                    >
                      All Items
                    </button>
                    {categories.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setActiveCategory(cat.slug)}
                        className={`px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
                          activeCategory === cat.slug
                            ? 'bg-violet-800 text-white'
                            : 'bg-white border border-zinc-200 text-zinc-700 hover:border-violet-300'
                        }`}
                      >
                        {cat.name}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {loadingCatalog ? (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                  {[1, 2, 3, 4].map((n) => (
                    <div key={n} className="h-72 rounded-2xl bg-zinc-200/60 animate-pulse" />
                  ))}
                </div>
              ) : products.length === 0 ? (
                <div className="rounded-2xl border border-zinc-200 bg-white p-10 text-center">
                  <p className="text-sm font-semibold text-zinc-800">No matching products found</p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setActiveCategory('all');
                    }}
                    className="mt-3 px-4 py-2 rounded-xl bg-violet-100 text-violet-900 text-xs font-semibold"
                  >
                    Reset Filters
                  </button>
                </div>
              ) : activeCategory === 'all' && distributionMode === 'grouped' ? (
                <div className="space-y-8">
                  {categoryDistribution
                    .filter((group) => group.items.length > 0)
                    .map((group) => (
                      <div key={group.category.id} className="space-y-3.5">
                        <div className="flex items-center justify-between border-b border-zinc-200/80 pb-2">
                          <div className="flex items-baseline gap-2.5">
                            <h3 className="text-base font-bold text-zinc-950">{group.category.name}</h3>
                            <span className="text-xs font-mono tabular-nums text-zinc-500">
                              {group.items.length} {group.items.length === 1 ? 'product' : 'products'} · {group.sharePct}% of catalog
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setActiveCategory(group.category.slug)}
                            className="text-xs font-semibold text-violet-800 hover:underline whitespace-nowrap"
                          >
                            Focus category
                          </button>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                          {group.items.map(renderProductCard)}
                        </div>
                      </div>
                    ))}
                </div>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-5">{products.map(renderProductCard)}</div>
              )}
            </section>
          </>
        )}

        {/* SHOPS DISCOVERY & INDIVIDUAL STOREFRONT */}
        {tab === 'shops' && (
          <section className="space-y-6">
            {selectedShop ? (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedShop(null)}
                  className="text-xs font-semibold text-violet-800 hover:underline"
                >
                  ← Back to all nearby shops
                </button>

                <div className="bg-white rounded-3xl border border-zinc-200 overflow-hidden grid grid-cols-1 md:grid-cols-12">
                  <div className="md:col-span-5 aspect-[4/3] md:aspect-auto">
                    <ResilientImage
                      src={selectedShop.image_url}
                      alt={selectedShop.name}
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="md:col-span-7 p-6 sm:p-8 flex flex-col justify-between gap-4">
                    <div>
                      <div className="text-xs font-medium text-zinc-500">
                        {selectedShop.category} · Hours {selectedShop.opening_hours}–{selectedShop.closing_hours}
                      </div>
                      <h1 className="text-2xl sm:text-3xl font-extrabold text-zinc-950 mt-1">{selectedShop.name}</h1>
                      <p className="text-sm text-zinc-600 mt-1">{selectedShop.address}</p>
                      <div className="flex items-center gap-4 mt-3 text-xs font-mono tabular-nums text-zinc-700">
                        <span className="inline-flex items-center gap-1 font-semibold">
                          <Star className="w-4 h-4 fill-amber-400 text-amber-400" />
                          {selectedShop.rating}
                        </span>
                        <span>·</span>
                        <span className="text-violet-800 font-semibold">{selectedShop.eta_mins} min delivery</span>
                        <span>·</span>
                        <span>{selectedShop.is_open ? 'Open for orders' : 'Currently closed'}</span>
                      </div>
                    </div>

                    {shopDetailCoupons.length > 0 && (
                      <div className="pt-4 border-t border-zinc-100 space-y-2">
                        <div className="text-xs font-semibold text-zinc-700">Active Store Coupons</div>
                        <div className="flex flex-wrap gap-2">
                          {shopDetailCoupons.map((cpn) => (
                            <div
                              key={cpn.id}
                              className="px-3 py-2 rounded-xl bg-[#F4F2F9] border border-violet-200 text-xs"
                            >
                              <span className="font-mono font-bold text-violet-900">{cpn.code}</span>
                              <span className="text-zinc-600 ml-2">
                                {cpn.discount_percent}% OFF (min ₹{cpn.min_order_value})
                                {cpn.type === 'personalized' ? ' · Exclusive to you' : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <h2 className="text-lg font-bold text-zinc-950">Store Catalog ({shopDetailProducts.length})</h2>
                    {shopCategoryGroups.length > 1 && (
                      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                        <button
                          type="button"
                          onClick={() => setShopCategoryFilter('all')}
                          className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap ${
                            shopCategoryFilter === 'all'
                              ? 'bg-violet-800 text-white'
                              : 'bg-white border border-zinc-200 text-zinc-700'
                          }`}
                        >
                          All Categories
                        </button>
                        {shopCategoryGroups.map((grp) => (
                          <button
                            key={grp.slug}
                            type="button"
                            onClick={() => setShopCategoryFilter(grp.slug)}
                            className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap ${
                              shopCategoryFilter === grp.slug
                                ? 'bg-violet-800 text-white'
                                : 'bg-white border border-zinc-200 text-zinc-700'
                            }`}
                          >
                            {grp.name} ({grp.items.length})
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {shopCategoryFilter === 'all' ? (
                    <div className="space-y-6">
                      {shopCategoryGroups.map((grp) => (
                        <div key={grp.slug} className="space-y-3">
                          <div className="text-sm font-bold text-zinc-900 border-b border-zinc-200/80 pb-1.5">
                            {grp.name} · <span className="font-mono text-zinc-500">{grp.items.length}</span>
                          </div>
                          <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                            {grp.items.map((p) => renderProductCard({ ...p, shop_name: selectedShop.name }))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                      {shopDetailProducts
                        .filter((p) => p.category_slug === shopCategoryFilter)
                        .map((p) => renderProductCard({ ...p, shop_name: selectedShop.name }))}
                    </div>
                  )}
                </div>

                {shopReviews.length > 0 && (
                  <div className="bg-white rounded-2xl border border-zinc-200 p-6 space-y-4">
                    <h3 className="text-base font-bold text-zinc-950">Customer Reviews</h3>
                    <div className="divide-y divide-zinc-100">
                      {shopReviews.map((rev) => (
                        <div key={rev.id} className="py-3 flex items-start justify-between gap-4">
                          <div>
                            <div className="text-sm font-semibold text-zinc-900">{rev.customer_name}</div>
                            <p className="text-xs text-zinc-600 mt-1">{rev.comment}</p>
                          </div>
                          <div className="text-xs font-mono font-bold text-amber-600 shrink-0">{rev.rating}/5 ★</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                <div>
                  <h1 className="text-2xl font-bold text-zinc-950">Registered Neighborhood Shops</h1>
                  <p className="text-xs text-zinc-500 mt-1">
                    Showing stores that deliver within radius to {customerLocation.label}
                  </p>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {shops.map((shop) => (
                    <div
                      key={shop.id}
                      className="bg-white rounded-2xl border border-zinc-200 overflow-hidden flex flex-col sm:flex-row"
                    >
                      <div className="sm:w-48 aspect-[4/3] sm:aspect-auto shrink-0">
                        <ResilientImage src={shop.image_url} alt={shop.name} className="w-full h-full object-cover" />
                      </div>
                      <div className="p-5 flex-1 flex flex-col justify-between gap-3">
                        <div>
                          <div className="text-xs text-zinc-500">
                            {shop.category} · {shop.is_open ? 'Open' : 'Closed'}
                          </div>
                          <h3 className="text-lg font-bold text-zinc-950 mt-0.5">{shop.name}</h3>
                          <p className="text-xs text-zinc-500 mt-1">{shop.address}</p>
                        </div>
                        <div className="flex items-center justify-between pt-3 border-t border-zinc-100">
                          <span className="text-xs font-mono text-zinc-600">
                            {shop.eta_mins}m · {shop.distance_km}km · ★ {shop.rating}
                          </span>
                          <button
                            type="button"
                            onClick={() => openShopDetail(shop)}
                            className="px-4 py-2 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
                          >
                            Shop Now
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        )}

        {/* OFFERS & PERSONALIZED COUPONS */}
        {tab === 'offers' && (
          <section className="space-y-6">
            <div>
              <h1 className="text-2xl font-bold text-zinc-950">Your Coupons & Store Offers</h1>
              <p className="text-xs text-zinc-500 mt-1">
                Personalized coupons assigned to {user?.name || 'you'} appear here automatically and are verified on the
                server.
              </p>
            </div>

            {myCoupons.length === 0 ? (
              <div className="bg-white rounded-2xl border border-zinc-200 p-10 text-center">
                <Tag className="w-8 h-8 text-zinc-400 mx-auto mb-2" />
                <p className="text-sm font-semibold text-zinc-800">No active coupons right now</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {myCoupons.map((cpn) => (
                  <div
                    key={cpn.id}
                    className={`rounded-2xl border p-5 flex flex-col justify-between gap-4 ${
                      cpn.type === 'personalized'
                        ? 'bg-gradient-to-br from-violet-50 to-white border-violet-300'
                        : 'bg-white border-zinc-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-violet-800">
                          {cpn.type === 'personalized' ? `Exclusive for ${user?.name}` : 'Storewide Offer'} ·{' '}
                          {cpn.shop_name}
                        </div>
                        <div className="text-2xl font-extrabold font-mono text-zinc-950 mt-1">{cpn.code}</div>
                        <div className="text-sm text-zinc-700 mt-1">
                          {cpn.discount_percent}% OFF up to ₹{cpn.max_discount} · Min order ₹{cpn.min_order_value}
                        </div>
                      </div>
                      <Tag className="w-5 h-5 text-violet-700 shrink-0" />
                    </div>

                    <div className="flex items-center justify-between pt-3 border-t border-zinc-200/70 text-xs">
                      <span className="text-zinc-500 font-mono">
                        Expires {cpn.expiry_date} · Redeemed {cpn.my_redemptions || 0}x
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setCouponInput(cpn.code);
                          if (cart.length > 0 && cartShopId === cpn.shop_id) {
                            setCartOpen(true);
                            handleApplyCoupon(cpn.code);
                          } else {
                            const s = shops.find((sh) => sh.id === cpn.shop_id);
                            if (s) openShopDetail(s);
                            else setTab('home');
                            pushToast('Coupon copied', `Add items from ${cpn.shop_name} and apply ${cpn.code}.`, 'info');
                          }
                        }}
                        className="px-3.5 py-2 rounded-xl bg-violet-800 text-white font-semibold hover:bg-violet-900"
                      >
                        {cartShopId === cpn.shop_id ? 'Apply in Bag' : 'Shop Store'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* LIVE ORDER TRACKING & HISTORY */}
        {tab === 'orders' && (
          <section className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h1 className="text-2xl font-bold text-zinc-950">Order Tracking & History</h1>
                <p className="text-xs text-zinc-500 mt-1">Live Socket.IO updates from shop kitchen and driver GPS</p>
              </div>
            </div>

            {myOrders.length === 0 ? (
              <div className="bg-white rounded-2xl border border-zinc-200 p-10 text-center">
                <Package className="w-8 h-8 text-zinc-400 mx-auto mb-2" />
                <p className="text-sm font-semibold text-zinc-800">No orders placed yet</p>
                <button
                  type="button"
                  onClick={() => setTab('home')}
                  className="mt-3 px-4 py-2 rounded-xl bg-violet-800 text-white text-xs font-semibold"
                >
                  Start Shopping
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Order Selector List */}
                <div className="lg:col-span-4 space-y-3">
                  {myOrders.map((ord) => (
                    <button
                      key={ord.id}
                      type="button"
                      onClick={() => setActiveTrackOrderId(ord.id)}
                      className={`w-full text-left p-4 rounded-2xl border transition-all ${
                        trackedOrder?.id === ord.id
                          ? 'bg-violet-50/70 border-violet-500 shadow-sm'
                          : 'bg-white border-zinc-200 hover:border-violet-300'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs font-mono">
                        <span className="font-bold text-violet-950">{ord.order_code}</span>
                        <span className="text-zinc-500">₹{ord.final_amount}</span>
                      </div>
                      <div className="text-sm font-semibold text-zinc-900 mt-1">{ord.shop_name}</div>
                      <div className="text-xs text-zinc-600 mt-1 capitalize">
                        Status: <span className="font-semibold text-violet-800">{ord.order_status.replace(/_/g, ' ')}</span>
                      </div>
                    </button>
                  ))}
                </div>

                {/* Detailed Live Tracking Panel */}
                {trackedOrder && (
                  <div className="lg:col-span-8 space-y-5">
                    <div className="bg-white rounded-2xl border border-zinc-200 p-6 space-y-5">
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 pb-4">
                        <div>
                          <div className="text-xs font-mono text-zinc-500">
                            {trackedOrder.order_code} · {new Date(trackedOrder.created_at).toLocaleString()}
                          </div>
                          <h2 className="text-xl font-bold text-zinc-950 mt-0.5">{trackedOrder.shop_name}</h2>
                        </div>
                        <div className="text-right font-mono tabular-nums">
                          <div className="text-lg font-bold text-zinc-950">₹{trackedOrder.final_amount}</div>
                          <div className="text-xs text-zinc-500 uppercase">
                            {trackedOrder.payment_method} · {trackedOrder.payment_status}
                          </div>
                        </div>
                      </div>

                      {/* 8-Stage Timeline */}
                      {trackedOrder.order_status === 'rejected' || trackedOrder.order_status === 'cancelled' ? (
                        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-sm text-rose-800 font-medium">
                          This order was {trackedOrder.order_status}. Any stocked items were restored.
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                          {ORDER_STEPS.map((step, idx) => {
                            const currentIdx = getStepIndex(trackedOrder.order_status);
                            const done = idx <= currentIdx;
                            return (
                              <div
                                key={step.key}
                                className={`p-3 rounded-xl border text-xs ${
                                  done
                                    ? 'bg-violet-50 border-violet-300 text-violet-950 font-semibold'
                                    : 'bg-zinc-50 border-zinc-200 text-zinc-400'
                                }`}
                              >
                                <div className="flex items-center gap-1.5">
                                  <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${done ? 'text-violet-700' : 'text-zinc-300'}`} />
                                  <span className="truncate">{step.label}</span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Live Map with Driver Coordinates */}
                      <HyperlocalMap
                        shopPoint={
                          trackedOrder.shop_lat && trackedOrder.shop_lng
                            ? { lat: trackedOrder.shop_lat, lng: trackedOrder.shop_lng, label: trackedOrder.shop_name }
                            : null
                        }
                        customerPoint={{
                          lat: trackedOrder.delivery_lat,
                          lng: trackedOrder.delivery_lng,
                          label: 'Delivery Point',
                        }}
                        driverPoint={
                          trackedOrder.driver_lat &&
                          trackedOrder.driver_lng &&
                          trackedOrder.order_status !== 'delivered'
                            ? {
                                lat: trackedOrder.driver_lat,
                                lng: trackedOrder.driver_lng,
                                label: trackedOrder.driver_name || 'Driver',
                              }
                            : null
                        }
                        etaMins={trackedOrder.eta_mins}
                        navigationTarget={{
                          lat: trackedOrder.delivery_lat,
                          lng: trackedOrder.delivery_lng,
                          label: trackedOrder.shop_name || 'Delivery Point',
                        }}
                        trackingActive={
                          Boolean(trackedOrder.driver_id) &&
                          !['delivered', 'cancelled', 'rejected'].includes(trackedOrder.order_status)
                        }
                      />

                      {/* Driver Card */}
                      {trackedOrder.driver_id && (
                        <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl bg-[#F4F2F9] border border-violet-200/80">
                          <div className="flex items-center gap-3">
                            <ResilientImage
                              src={trackedOrder.driver_avatar}
                              alt={trackedOrder.driver_name || 'Delivery partner'}
                              className="w-12 h-12 rounded-full object-cover border border-violet-300"
                            />
                            <div>
                              <div className="text-sm font-bold text-zinc-950">{trackedOrder.driver_name}</div>
                              <div className="text-xs text-zinc-600">
                                {trackedOrder.driver_vehicle_type} · {trackedOrder.driver_vehicle_number}
                              </div>
                            </div>
                          </div>
                          {trackedOrder.driver_phone && (
                            <a
                              href={`tel:${trackedOrder.driver_phone}`}
                              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white border border-violet-300 text-xs font-semibold text-violet-900 hover:bg-violet-50"
                            >
                              <Phone className="w-3.5 h-3.5" />
                              Call Driver
                            </a>
                          )}
                        </div>
                      )}

                      {/* Delivery Proof Photograph */}
                      {trackedOrder.delivery_proof_url && (
                        <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <div className="text-sm font-bold text-emerald-950">Delivery Proof Photograph</div>
                            <span className="text-xs font-semibold text-emerald-800">
                              {trackedOrder.proof_verified ? 'Verified by Shop' : 'Uploaded by Driver'}
                            </span>
                          </div>
                          <div className="max-w-sm rounded-xl overflow-hidden border border-emerald-200 bg-white">
                            <ResilientImage
                              src={trackedOrder.delivery_proof_url}
                              alt="Proof of delivery photograph"
                              className="w-full h-48 object-cover"
                            />
                          </div>
                        </div>
                      )}

                      {/* Itemized Receipt */}
                      <div className="border-t border-zinc-100 pt-4 space-y-2 text-xs">
                        <div className="font-semibold text-zinc-900 mb-2">Order Items</div>
                        {trackedOrder.items.map((it) => (
                          <div key={it.id} className="flex justify-between text-zinc-700">
                            <span>
                              {it.quantity} × {it.product_name} {it.variant ? `(${it.variant})` : ''}
                            </span>
                            <span className="font-mono tabular-nums font-medium">₹{it.total_price}</span>
                          </div>
                        ))}
                        {trackedOrder.discount_amount > 0 && (
                          <div className="flex justify-between text-emerald-700 font-medium pt-1">
                            <span>Coupon Discount ({trackedOrder.coupon_code})</span>
                            <span className="font-mono tabular-nums">-₹{trackedOrder.discount_amount}</span>
                          </div>
                        )}
                      </div>

                      {/* Review Form if Delivered */}
                      {trackedOrder.order_status === 'delivered' && (
                        <div className="border-t border-zinc-100 pt-4 space-y-3">
                          <div className="text-xs font-bold text-zinc-900">Rate Your Delivery Experience</div>
                          <div className="flex flex-wrap items-center gap-3">
                            <select
                              value={reviewRating}
                              onChange={(e) => setReviewRating(Number(e.target.value))}
                              className="px-3 py-2 text-xs border border-zinc-300 rounded-xl bg-white"
                            >
                              {[5, 4, 3, 2, 1].map((r) => (
                                <option key={r} value={r}>
                                  {r} Stars
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              value={reviewComment}
                              onChange={(e) => setReviewComment(e.target.value)}
                              placeholder="How was the product freshness and speed?"
                              className="flex-1 min-w-[200px] px-3 py-2 text-xs border border-zinc-300 rounded-xl"
                            />
                            <button
                              type="button"
                              onClick={() => handleSubmitReview(trackedOrder.id)}
                              className="px-4 py-2 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
                            >
                              Submit Review
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* CUSTOMER PROFILE */}
        {tab === 'profile' && (
          <section className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h1 className="text-2xl font-bold text-zinc-950">{user?.name || 'Guest Customer'}</h1>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {user?.email} · {user?.phone}
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenPortalModal}
                className="px-4 py-2 rounded-xl border border-violet-300 text-violet-900 text-xs font-semibold hover:bg-violet-50"
              >
                Switch Account / Sign In
              </button>
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {[
                { id: 'info', label: 'Personal Info' },
                { id: 'addresses', label: `Saved Addresses (${addresses.length})` },
                { id: 'wishlist', label: `Wishlist (${wishlist.length})` },
                { id: 'payments', label: `Payment History (${paymentHistory.length})` },
                { id: 'support', label: 'Support & Complaints' },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setProfileTab(t.id as typeof profileTab)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold whitespace-nowrap ${
                    profileTab === t.id
                      ? 'bg-violet-800 text-white'
                      : 'bg-white border border-zinc-200 text-zinc-700 hover:border-violet-300'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {profileTab === 'info' && (
              <form onSubmit={handleUpdateProfile} className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-xl space-y-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">Full Name</label>
                  <input
                    type="text"
                    required
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-zinc-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 mb-1">Mobile Number</label>
                  <input
                    type="tel"
                    required
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-zinc-300 rounded-xl"
                  />
                </div>
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
                >
                  Save Changes
                </button>
              </form>
            )}

            {profileTab === 'addresses' && (
              <div className="space-y-4">
                <button
                  type="button"
                  onClick={() => setAddressModalOpen(true)}
                  className="px-4 py-2.5 rounded-xl bg-violet-800 text-white text-xs font-semibold"
                >
                  + Add New Address
                </button>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {addresses.map((addr) => (
                    <div key={addr.id} className="bg-white rounded-2xl border border-zinc-200 p-5 flex justify-between gap-3">
                      <div>
                        <div className="text-sm font-bold text-zinc-950">
                          {addr.label} {addr.is_default ? '· Default' : ''}
                        </div>
                        <p className="text-xs text-zinc-600 mt-1">{addr.address_line}</p>
                        {addr.landmark && <p className="text-xs text-zinc-400 mt-0.5">{addr.landmark}</p>}
                        <button
                          type="button"
                          onClick={() => {
                            setCustomerLocation({
                              label: addr.label,
                              address: addr.address_line,
                              lat: addr.lat,
                              lng: addr.lng,
                            });
                            pushToast('Active address switched', addr.address_line, 'success');
                          }}
                          className="mt-3 text-xs font-semibold text-violet-800 hover:underline"
                        >
                          Deliver Here
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await apiRequest(`/addresses/${addr.id}`, { method: 'DELETE' });
                          loadCustomerData();
                        }}
                        className="text-zinc-400 hover:text-rose-600 h-8 w-8 flex items-center justify-center"
                        aria-label="Delete address"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {profileTab === 'wishlist' && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                {wishlist.length === 0 ? (
                  <div className="col-span-full bg-white rounded-2xl border border-zinc-200 p-8 text-center text-sm text-zinc-500">
                    Your wishlist is empty. Tap the heart icon on any product to save it.
                  </div>
                ) : (
                  wishlist.map(renderProductCard)
                )}
              </div>
            )}

            {profileTab === 'payments' && (
              <div className="bg-white rounded-2xl border border-zinc-200 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F4F2F9] text-zinc-600 border-b border-zinc-200">
                    <tr>
                      <th className="py-3 px-4">Order</th>
                      <th className="py-3 px-4">Shop</th>
                      <th className="py-3 px-4">Method</th>
                      <th className="py-3 px-4">Reference</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100">
                    {paymentHistory.map((p) => (
                      <tr key={p.id}>
                        <td className="py-3 px-4 font-mono font-semibold text-violet-950">{p.order_code}</td>
                        <td className="py-3 px-4">{p.shop_name}</td>
                        <td className="py-3 px-4 uppercase">{p.method}</td>
                        <td className="py-3 px-4 font-mono text-zinc-500">{p.transaction_ref}</td>
                        <td className="py-3 px-4 capitalize font-medium">{p.status}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-bold">₹{p.amount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {profileTab === 'support' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  pushToast('Support ticket submitted', `Reference #SUP-${Date.now().toString().slice(-4)} created.`, 'success');
                  setSupportSubject('');
                  setSupportMsg('');
                }}
                className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-xl space-y-4"
              >
                <div className="text-sm font-bold text-zinc-950">Report an Order Issue or Complaint</div>
                <input
                  type="text"
                  required
                  value={supportSubject}
                  onChange={(e) => setSupportSubject(e.target.value)}
                  placeholder="Subject (e.g., Missing item or late delivery)"
                  className="w-full px-3.5 py-2.5 text-sm border border-zinc-300 rounded-xl"
                />
                <textarea
                  required
                  rows={4}
                  value={supportMsg}
                  onChange={(e) => setSupportMsg(e.target.value)}
                  placeholder="Describe your issue and order code..."
                  className="w-full px-3.5 py-2.5 text-sm border border-zinc-300 rounded-xl"
                />
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
                >
                  Submit Support Request
                </button>
              </form>
            )}
          </section>
        )}
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-zinc-200 grid grid-cols-5 h-16">
        {[
          { id: 'home', label: 'Home', icon: Home },
          { id: 'shops', label: 'Shops', icon: Store },
          { id: 'offers', label: 'Offers', icon: Tag },
          { id: 'orders', label: 'Orders', icon: Truck },
          { id: 'profile', label: 'Profile', icon: UserIcon },
        ].map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id as CustomerTab)}
              className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold ${
                active ? 'text-violet-800' : 'text-zinc-500'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Slide-Over Shopping Bag & Checkout Drawer */}
      {cartOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-zinc-950/50 backdrop-blur-xs">
          <div className="w-full max-w-md bg-white h-full flex flex-col shadow-2xl">
            <div className="px-6 py-4 border-b border-zinc-200 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-zinc-950">Your Bag ({cartCount})</h2>
                <p className="text-xs text-zinc-500">
                  {cart.length > 0 ? cart[0].product.shop_name : 'Add neighborhood items to begin'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCartOpen(false)}
                className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-zinc-100"
                aria-label="Close bag"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-5">
              {cart.length === 0 ? (
                <div className="text-center py-12 space-y-3">
                  <ShoppingBag className="w-10 h-10 text-zinc-300 mx-auto" />
                  <p className="text-sm font-semibold text-zinc-700">Your shopping bag is empty</p>
                  <button
                    type="button"
                    onClick={() => setCartOpen(false)}
                    className="px-4 py-2 rounded-xl bg-violet-800 text-white text-xs font-semibold"
                  >
                    Browse Products
                  </button>
                </div>
              ) : (
                <>
                  {/* Cart Items */}
                  <div className="divide-y divide-zinc-100">
                    {cart.map((item) => (
                      <div key={`${item.product.id}-${item.variant}`} className="py-3 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-zinc-900 truncate">{item.product.name}</div>
                          <div className="text-xs text-zinc-500">
                            {item.variant} · ₹{item.product.selling_price}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <div className="flex items-center border border-violet-300 rounded-lg overflow-hidden">
                            <button
                              type="button"
                              onClick={() => updateCartQty(item.product.id, item.variant, -1)}
                              className="w-7 h-7 flex items-center justify-center text-violet-900 hover:bg-violet-50"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <span className="w-6 text-center text-xs font-mono font-bold tabular-nums">
                              {item.quantity}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateCartQty(item.product.id, item.variant, 1)}
                              className="w-7 h-7 flex items-center justify-center text-violet-900 hover:bg-violet-50"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>
                          <span className="w-14 text-right text-xs font-mono font-bold tabular-nums">
                            ₹{item.product.selling_price * item.quantity}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Coupon Input + Auto-surfaced Personalized Offers */}
                  <div className="rounded-2xl bg-[#F4F2F9] border border-violet-200/80 p-4 space-y-3">
                    <div className="text-xs font-bold text-violet-950">Apply Coupon</div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={couponInput}
                        onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                        placeholder="Enter code (e.g. RAHUL50)"
                        className="flex-1 px-3 py-2 text-xs font-mono uppercase bg-white border border-zinc-300 rounded-xl focus:outline-none focus:border-violet-600"
                      />
                      <button
                        type="button"
                        onClick={() => handleApplyCoupon()}
                        className="px-4 py-2 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
                      >
                        Apply
                      </button>
                    </div>

                    {shopCartCoupons.length > 0 && (
                      <div className="space-y-1.5 pt-1">
                        <div className="text-[11px] font-medium text-zinc-600">Available for this store:</div>
                        {shopCartCoupons.map((cpn) => (
                          <button
                            key={cpn.id}
                            type="button"
                            onClick={() => handleApplyCoupon(cpn.code)}
                            className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-white border border-violet-200 hover:border-violet-500 text-left text-xs"
                          >
                            <div>
                              <span className="font-mono font-bold text-violet-900">{cpn.code}</span>
                              <span className="text-zinc-600 ml-1.5">
                                {cpn.discount_percent}% OFF (min ₹{cpn.min_order_value})
                              </span>
                            </div>
                            <span className="text-violet-800 font-semibold">
                              {cpn.type === 'personalized' ? 'Yours · Apply' : 'Apply'}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Delivery Address & Payment Method */}
                  <div className="space-y-3">
                    <div className="text-xs font-bold text-zinc-900">Delivery Address</div>
                    <div className="p-3 rounded-xl border border-zinc-200 text-xs text-zinc-700 flex items-start justify-between gap-2">
                      <span>{customerLocation.address}</span>
                      <button
                        type="button"
                        onClick={() => setAddressModalOpen(true)}
                        className="text-violet-800 font-semibold shrink-0"
                      >
                        Change
                      </button>
                    </div>

                    <div className="text-xs font-bold text-zinc-900 pt-1">Payment Method</div>
                    <div className="grid grid-cols-3 gap-2">
                      {[
                        { id: 'upi', label: 'UPI' },
                        { id: 'razorpay', label: 'Razorpay' },
                        { id: 'cod', label: 'Cash (COD)' },
                      ].map((pm) => (
                        <button
                          key={pm.id}
                          type="button"
                          onClick={() => setPaymentMethod(pm.id as 'cod' | 'upi' | 'razorpay')}
                          className={`py-2.5 px-2 rounded-xl border text-xs font-semibold flex items-center justify-center gap-1 ${
                            paymentMethod === pm.id
                              ? 'bg-violet-800 text-white border-violet-800'
                              : 'bg-white text-zinc-700 border-zinc-300'
                          }`}
                        >
                          <CreditCard className="w-3.5 h-3.5" />
                          {pm.label}
                        </button>
                      ))}
                    </div>
                    {paymentMethod === 'upi' && (
                      <input
                        type="text"
                        value={upiId}
                        onChange={(e) => setUpiId(e.target.value)}
                        placeholder="Enter UPI ID (e.g., rahul@okaxis)"
                        className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-xl"
                      />
                    )}
                  </div>

                  {/* Bill Breakdown */}
                  <div className="border-t border-zinc-200 pt-4 space-y-2 text-xs">
                    <div className="flex justify-between text-zinc-600">
                      <span>Item Subtotal</span>
                      <span className="font-mono tabular-nums">₹{cartSubtotal}</span>
                    </div>
                    <div className="flex justify-between text-zinc-600">
                      <span>Delivery Fee {cartSubtotal >= 299 ? '(Free over ₹299)' : ''}</span>
                      <span className="font-mono tabular-nums">{deliveryFee === 0 ? 'FREE' : `₹${deliveryFee}`}</span>
                    </div>
                    <div className="flex justify-between text-zinc-600">
                      <span>Taxes (5% GST)</span>
                      <span className="font-mono tabular-nums">₹{taxAmount}</span>
                    </div>
                    {discountAmount > 0 && (
                      <div className="flex justify-between text-emerald-700 font-semibold">
                        <span>Coupon ({appliedCoupon?.coupon.code})</span>
                        <span className="font-mono tabular-nums">-₹{discountAmount}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-base font-bold text-zinc-950 pt-2 border-t border-zinc-200">
                      <span>Total Payable</span>
                      <span className="font-mono tabular-nums">₹{finalPayable}</span>
                    </div>
                  </div>
                </>
              )}
            </div>

            {cart.length > 0 && (
              <div className="p-5 border-t border-zinc-200 bg-white">
                <button
                  type="button"
                  disabled={checkoutBusy}
                  onClick={handleCheckout}
                  className="w-full py-3.5 rounded-xl bg-violet-800 hover:bg-violet-900 text-white font-bold text-sm transition-colors disabled:opacity-50"
                >
                  {checkoutBusy ? 'Confirming Order...' : `Pay ₹${finalPayable} & Place Order`}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Delivery Location & Saved Address Modal */}
      {addressModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/60 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl border border-violet-200 w-full max-w-xl max-h-[90vh] overflow-y-auto shadow-2xl p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-zinc-950">Select Delivery Location</h2>
              <button
                type="button"
                onClick={() => setAddressModalOpen(false)}
                className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-zinc-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <button
              type="button"
              onClick={handleDetectGps}
              className="w-full py-2.5 px-4 rounded-xl bg-violet-50 border border-violet-300 text-violet-900 text-xs font-semibold flex items-center justify-center gap-2 hover:bg-violet-100"
            >
              <Navigation className="w-4 h-4" />
              Detect Current GPS Location
            </button>

            {addresses.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-zinc-700">Saved Addresses</div>
                {addresses.map((addr) => (
                  <button
                    key={addr.id}
                    type="button"
                    onClick={() => {
                      setCustomerLocation({
                        label: addr.label,
                        address: addr.address_line,
                        lat: addr.lat,
                        lng: addr.lng,
                      });
                      setAddressModalOpen(false);
                    }}
                    className="w-full text-left p-3 rounded-xl border border-zinc-200 hover:border-violet-500 text-xs"
                  >
                    <div className="font-bold text-zinc-900">{addr.label}</div>
                    <div className="text-zinc-600 mt-0.5">{addr.address_line}</div>
                  </button>
                ))}
              </div>
            )}

            <form onSubmit={handleSaveAddress} className="space-y-3 border-t border-zinc-200 pt-4">
              <div className="text-xs font-bold text-zinc-900">Add New Address (Tap Map to Pin)</div>
              <HyperlocalMap
                interactivePick
                customerPoint={{ lat: newAddrLat, lng: newAddrLng, label: newAddrLabel || 'Pin' }}
                onPickLocation={(lat, lng) => {
                  setNewAddrLat(lat);
                  setNewAddrLng(lng);
                }}
                heightClass="h-44"
              />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  value={newAddrLabel}
                  onChange={(e) => setNewAddrLabel(e.target.value)}
                  placeholder="Label (Home/Work)"
                  className="px-3 py-2 text-xs border border-zinc-300 rounded-xl"
                />
                <input
                  type="text"
                  required
                  value={newAddrLine}
                  onChange={(e) => setNewAddrLine(e.target.value)}
                  placeholder="Full street address"
                  className="sm:col-span-2 px-3 py-2 text-xs border border-zinc-300 rounded-xl"
                />
              </div>
              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-violet-800 text-white text-xs font-semibold hover:bg-violet-900"
              >
                Save & Deliver Here
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
