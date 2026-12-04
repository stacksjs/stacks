---
title: Checkout Form
description: "The Checkout Form module provides UI components and functionality for building shopping carts, checkout flows, and payment forms. This guide covers cart ma..."
---
# Checkout Form

The Checkout Form module provides UI components and functionality for building shopping carts, checkout flows, and payment forms. This guide covers cart management, checkout UI components, and integration with payment processing.

## Getting Started

Import the checkout helpers:

```ts
import { manageCheckout } from '@stacksjs/payments'
```

`Cart` and `CartItem` need no import. Every model is injected as a server
global, so `await Cart.find(id)` works in routes, actions and jobs with no
import statement. (`Error` and `Request` are the two exceptions - a global
`Error` would mean `throw new Error(...)` constructed a database row - and
those two are imported directly.)

## Cart Management

### Creating a Cart

```ts
async function createCart(userId?: number): Promise<CartModel> {
  const cart = await Cart.create({
    user_id: userId || null,
    session_id: userId ? null : generateSessionId(),
    status: 'active',
    currency: 'USD',
    created_at: new Date().toISOString(),
  })

  return cart
}

function generateSessionId(): string {
  return `sess_${randomUUIDv7()}`
}
```

### Adding Items to Cart

```ts
async function addToCart(
  cartId: number,
  productId: number,
  quantity: number = 1,
  options?: Record<string, any>
): Promise<CartItemModel> {
  // Check if item already exists in cart
  const existingItem = await CartItem
    .where('cart_id', '=', cartId)
    .where('product_id', '=', productId)
    .first()

  if (existingItem) {
    // Update quantity
    await existingItem.update({
      quantity: existingItem.quantity + quantity,
    })
    return existingItem
  }

  // Get product details
  const product = await Product.find(productId)

  if (!product) throw new Error('Product not found')

  // Add new item
  const cartItem = await CartItem.create({
    cart_id: cartId,
    product_id: productId,
    quantity,
    unit_price: product.price,
    options: JSON.stringify(options || {}),
  })

  // Update cart totals
  await updateCartTotals(cartId)

  return cartItem
}
```

### Updating Cart Items

```ts
async function updateCartItem(
  cartItemId: number,
  quantity: number
): Promise<CartItemModel> {
  const cartItem = await CartItem.find(cartItemId)

  if (!cartItem) throw new Error('Cart item not found')

  if (quantity <= 0) {
    await cartItem.delete()
  } else {
    await cartItem.update({ quantity })
  }

  await updateCartTotals(cartItem.cart_id)

  return cartItem
}
```

### Removing Items from Cart

```ts
async function removeFromCart(cartItemId: number): Promise<void> {
  const cartItem = await CartItem.find(cartItemId)

  if (!cartItem) throw new Error('Cart item not found')

  const cartId = cartItem.cart_id

  await cartItem.delete()
  await updateCartTotals(cartId)
}
```

### Calculating Cart Totals

```ts
async function updateCartTotals(cartId: number): Promise<void> {
  const items = await CartItem
    .where('cart_id', '=', cartId)
    .get()

  const subtotal = items.reduce((sum, item) => {
    return sum + (item.unit_price * item.quantity)
  }, 0)

  // Apply discounts if any
  const cart = await Cart.find(cartId)
  let discount = 0

  if (cart?.coupon_code) {
    discount = await calculateDiscount(cart.coupon_code, subtotal)
  }

  // Calculate tax
  const taxRate = 0.0825 // 8.25% - adjust based on location
  const tax = Math.round((subtotal - discount) * taxRate)

  const total = subtotal - discount + tax

  await Cart.where('id', '=', cartId).update({
    subtotal,
    discount,
    tax,
    total,
  })
}
```

### Applying Coupon Codes

```ts
async function applyCoupon(
  cartId: number,
  couponCode: string
): Promise<{ success: boolean, message: string }> {
  const coupon = await Coupon
    .where('code', '=', couponCode)
    .where('status', '=', 'active')
    .first()

  if (!coupon) {
    return { success: false, message: 'Invalid coupon code' }
  }

  // Check expiry
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { success: false, message: 'Coupon has expired' }
  }

  // Check usage limit
  if (coupon.usage_limit && coupon.usage_count >= coupon.usage_limit) {
    return { success: false, message: 'Coupon usage limit reached' }
  }

  await Cart.where('id', '=', cartId).update({
    coupon_code: couponCode,
    coupon_id: coupon.id,
  })

  await updateCartTotals(cartId)

  return { success: true, message: 'Coupon applied successfully' }
}
```

## Checkout Components

### Cart Summary Component

```html
<!-- resources/components/CartSummary.stx -->
<script client>
const cart = state({ subtotal: 0, discount: 0, tax: 0, total: 0 })
const cartItems = state<Array<{ id: number, quantity: number, unit_price: number, product: { name: string, image: string } }>>([])
const couponCode = state('')

async function loadCart() {
  const response = await fetch('/api/cart')
  const data = await response.json()
  cart.set(data.cart)
  cartItems.set(data.items)
}

async function increaseQuantity(item: { id: number, quantity: number }) {
  await fetch(`/api/cart/items/${item.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quantity: item.quantity + 1 }),
  })
  await loadCart()
}

async function decreaseQuantity(item: { id: number, quantity: number }) {
  if (item.quantity <= 1) {
    await removeItem(item)
  }
  else {
    await fetch(`/api/cart/items/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quantity: item.quantity - 1 }),
    })
    await loadCart()
  }
}

async function removeItem(item: { id: number }) {
  await fetch(`/api/cart/items/${item.id}`, { method: 'DELETE' })
  await loadCart()
}

async function applyCoupon() {
  await fetch('/api/cart/coupon', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: couponCode() }),
  })
  await loadCart()
}

function proceedToCheckout() {
  navigate('/checkout')
}

function formatPrice(cents: number) {
  return (cents / 100).toFixed(2)
}

onMount(loadCart)
</script>

<template>
  <div class="space-y-6 p-6 bg-white border border-neutral-200 rounded-xl">
    <h2 class="font-semibold text-xl">Order Summary</h2>

    <div class="space-y-4">
      @for(item of cartItems())
        <div class="flex gap-4 items-center justify-between">
          <img src="{{ item.product.image }}" alt="{{ item.product.name }}" class="h-14 w-14 rounded object-cover" />
          <div class="flex-1">
            <h3 class="font-medium">{{ item.product.name }}</h3>
            <p class="text-neutral-600 text-sm">${{ formatPrice(item.unit_price) }}</p>
          </div>
          <div class="flex gap-2 items-center">
            <button type="button" class="px-2 py-1 border rounded" @click="decreaseQuantity(item)">-</button>
            <span>{{ item.quantity }}</span>
            <button type="button" class="px-2 py-1 border rounded" @click="increaseQuantity(item)">+</button>
          </div>
          <button type="button" class="text-red-600 text-sm" @click="removeItem(item)">
            Remove
          </button>
        </div>
      @endfor
    </div>

    <div class="space-y-2 pt-4 border-t border-neutral-200 text-sm">
      <div class="flex justify-between">
        <span>Subtotal</span>
        <span @text="`$${formatPrice(cart().subtotal)}`">$0.00</span>
      </div>
      <div @show="cart().discount > 0" class="flex justify-between text-emerald-700">
        <span>Discount</span>
        <span @text="`-$${formatPrice(cart().discount)}`">-$0.00</span>
      </div>
      <div class="flex justify-between">
        <span>Tax</span>
        <span @text="`$${formatPrice(cart().tax)}`">$0.00</span>
      </div>
      <div class="flex justify-between pt-2 border-t font-semibold text-base">
        <span>Total</span>
        <span @text="`$${formatPrice(cart().total)}`">$0.00</span>
      </div>
    </div>

    <div class="flex gap-2">
      <input
        type="text"
        placeholder="Enter coupon code"
        class="flex-1 px-3 py-2 border border-neutral-300 rounded-md"
        @model="couponCode"
      />
      <button type="button" class="px-4 py-2 border border-neutral-300 rounded-md" @click="applyCoupon()">Apply</button>
    </div>

    <button type="button" class="w-full px-4 py-2.5 text-white bg-blue-600 hover:bg-blue-700 rounded-md font-medium" @click="proceedToCheckout()">
      Proceed to Checkout
    </button>
  </div>
</template>
```

### Checkout Form Component

```html
<!-- resources/components/CheckoutForm.stx -->
<script server>
const states = [
  { code: 'CA', name: 'California' },
  { code: 'NY', name: 'New York' },
  { code: 'TX', name: 'Texas' },
]
</script>

<script client>
import { loadStripe } from '@stripe/stripe-js'

const stripe = state<any>(null)
const cardElement = state<any>(null)
const cardError = state('')
const processing = state(false)

const email = state('')
const firstName = state('')
const lastName = state('')
const address = state('')
const apartment = state('')
const city = state('')
const stateCode = state('')
const zipCode = state('')

const cart = state<{ id?: number, subtotal: number, tax: number, total: number }>({ subtotal: 0, tax: 0, total: 0 })
const cartItems = state<Array<{ id: number, quantity: number, unit_price: number, product: { name: string } }>>([])
const shippingCost = state(0)

async function initStripe() {
  const instance = await loadStripe(stripePublishableKey)
  if (!instance) return
  stripe.set(instance)

  const elements = instance.elements()
  const card = elements.create('card', {
    style: {
      base: {
        fontSize: '16px',
        color: '#424770',
        '::placeholder': { color: '#aab7c4' },
      },
      invalid: {
        color: '#9e2146',
      },
    },
  })

  card.mount('#card-element')
  card.on('change', (event: { error?: { message: string } }) => {
    cardError.set(event.error ? event.error.message : '')
  })

  cardElement.set(card)
}

async function submitCheckout() {
  if (processing()) return
  processing.set(true)

  try {
    const response = await fetch('/api/checkout/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cart_id: cart().id,
        shipping: {
          name: `${firstName()} ${lastName()}`,
          address: {
            line1: address(),
            line2: apartment(),
            city: city(),
            state: stateCode(),
            postal_code: zipCode(),
            country: 'US',
          },
        },
        email: email(),
      }),
    })

    const { clientSecret, orderId } = await response.json()

    const { error, paymentIntent } = await stripe().confirmCardPayment(
      clientSecret,
      {
        payment_method: {
          card: cardElement(),
          billing_details: {
            name: `${firstName()} ${lastName()}`,
            email: email(),
          },
        },
      },
    )

    if (error) {
      cardError.set(error.message)
    }
    else if (paymentIntent.status === 'succeeded') {
      navigate(`/order/success?order_id=${encodeURIComponent(String(orderId))}`)
    }
  }
  catch {
    cardError.set('An error occurred. Please try again.')
  }
  finally {
    processing.set(false)
  }
}

function formatPrice(cents: number) {
  return (cents / 100).toFixed(2)
}

onMount(async () => {
  await initStripe()
})
</script>

<template>
  <form @submit.prevent="submitCheckout()" class="space-y-6">
    <!-- Contact Information -->
    <section class="space-y-3">
      <h2 class="font-semibold text-lg">Contact Information</h2>
      <div>
        <label for="email" class="block text-sm font-medium">Email</label>
        <input id="email" type="email" required class="w-full px-3 py-2 border rounded-md" @model="email" />
      </div>
    </section>

    <!-- Shipping Address -->
    <section class="space-y-3">
      <h2 class="font-semibold text-lg">Shipping Address</h2>
      <div class="grid gap-3 grid-cols-2">
        <div>
          <label for="firstName" class="block text-sm font-medium">First Name</label>
          <input id="firstName" required class="w-full px-3 py-2 border rounded-md" @model="firstName" />
        </div>
        <div>
          <label for="lastName" class="block text-sm font-medium">Last Name</label>
          <input id="lastName" required class="w-full px-3 py-2 border rounded-md" @model="lastName" />
        </div>
      </div>
      <div>
        <label for="address" class="block text-sm font-medium">Address</label>
        <input id="address" required class="w-full px-3 py-2 border rounded-md" @model="address" />
      </div>
      <div>
        <label for="apartment" class="block text-sm font-medium">Apartment, suite, etc. (optional)</label>
        <input id="apartment" class="w-full px-3 py-2 border rounded-md" @model="apartment" />
      </div>
      <div class="grid gap-3 grid-cols-3">
        <div>
          <label for="city" class="block text-sm font-medium">City</label>
          <input id="city" required class="w-full px-3 py-2 border rounded-md" @model="city" />
        </div>
        <div>
          <label for="state" class="block text-sm font-medium">State</label>
          <select id="state" required class="w-full px-3 py-2 border rounded-md" @model="stateCode">
            <option value="">Select state</option>
            @foreach(states as st)
              <option value="{{ st.code }}">{{ st.name }}</option>
            @endforeach
          </select>
        </div>
        <div>
          <label for="zipCode" class="block text-sm font-medium">ZIP Code</label>
          <input id="zipCode" required class="w-full px-3 py-2 border rounded-md" @model="zipCode" />
        </div>
      </div>
    </section>

    <!-- Payment -->
    <section class="space-y-3">
      <h2 class="font-semibold text-lg">Payment</h2>
      <div id="card-element" class="p-3 border rounded-md"></div>
      <div @show="cardError()" class="text-red-600 text-sm" @text="cardError()"></div>
    </section>

    <button type="submit" class="w-full px-4 py-2.5 text-white bg-blue-600 hover:bg-blue-700 rounded-md font-medium">
      <span @text="processing() ? 'Processing...' : `Pay $${formatPrice(cart().total + shippingCost())}`">Pay</span>
    </button>
  </form>
</template>
```

## Checkout Session API

### Create Payment Intent

```ts
// routes/api.ts
route.post('/api/checkout/create-payment-intent', async (request) => {
  const { cart_id, shipping, email } = await request.json()

  const cart = await Cart.with(['items', 'items.product']).find(cart_id)

  if (!cart) {
    return Response.json({ error: 'Cart not found' }, { status: 404 })
  }

  // Create order
  const order = await Order.create({
    user_id: request.user?.id,
    cart_id: cart.id,
    email,
    shipping_address: JSON.stringify(shipping.address),
    shipping_name: shipping.name,
    subtotal: cart.subtotal,
    tax: cart.tax,
    discount: cart.discount,
    shipping_cost: calculateShipping(shipping.address),
    total: cart.total + calculateShipping(shipping.address),
    status: 'pending',
  })

  // Create payment intent
  const paymentIntent = await stripe.paymentIntents.create({
    amount: order.total,
    currency: 'usd',
    metadata: {
      order_id: order.id.toString(),
      cart_id: cart.id.toString(),
    },
  })

  return Response.json({
    clientSecret: paymentIntent.client_secret,
    orderId: order.id,
  })
})
```

### Hosted Checkout Session

```ts
async function createCheckoutSession(
  cartId: number,
  userId: number,
  successUrl: string,
  cancelUrl: string
) {
  const cart = await Cart.with(['items', 'items.product']).find(cartId)

  if (!cart) throw new Error('Cart not found')

  const lineItems = cart.items.map(item => ({
    price_data: {
      currency: 'usd',
      product_data: {
        name: item.product.name,
        images: [item.product.image],
      },
      unit_amount: item.unit_price,
    },
    quantity: item.quantity,
  }))

  const user = await User.find(userId)

  const session = await manageCheckout.create(user, {
    mode: 'payment',
    line_items: lineItems,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: {
      cart_id: cartId.toString(),
      user_id: userId.toString(),
    },
  })

  return session
}
```

## API Endpoints

```
GET    /api/cart                      # Get current cart
POST   /api/cart/items                # Add item to cart
PATCH  /api/cart/items/{id}           # Update cart item
DELETE /api/cart/items/{id}           # Remove cart item
POST   /api/cart/coupon               # Apply coupon
DELETE /api/cart/coupon               # Remove coupon
POST   /api/checkout/create-payment-intent  # Create payment intent
POST   /api/checkout/session          # Create Stripe checkout session
```

### Example API Usage

```ts
// Add to cart
const response = await fetch('/api/cart/items', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    product_id: 123,
    quantity: 2,
  }),
})

// Create checkout session
const response = await fetch('/api/checkout/session', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  },
  body: JSON.stringify({
    success_url: 'https://yourapp.com/success',
    cancel_url: 'https://yourapp.com/cart',
  }),
})
const { url } = await response.json()
navigate(url)
```

## Error Handling

```ts
try {
  const result = await submitCheckout()
} catch (error) {
  if (error.type === 'card_error') {
    // Display card error to user
    showError(error.message)
  } else if (error.type === 'validation_error') {
    // Form validation error
    showValidationErrors(error.errors)
  } else {
    // Generic error
    showError('An error occurred. Please try again.')
  }
}
```

This documentation covers the essential checkout form and cart management functionality. Each component is designed for a smooth checkout experience with proper error handling and validation.
