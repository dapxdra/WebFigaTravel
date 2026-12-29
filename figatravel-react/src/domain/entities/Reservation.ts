export type ReservationStatus = 'pending' | 'paid' | 'failed'

export interface Reservation {
  id: string
  orderNumber: string
  fullName: string
  email: string
  phone?: string
  travelDate?: string
  pickupTime?: string
  pickupLocation?: string
  dropoffLocation?: string
  // Absent for custom (km-priced) routes, which are not tied to a package.
  packageId?: string
  amount: number
  currency: string
  status: ReservationStatus
  tilopayTransactionId?: string
  createdAt: string
}

export interface ReservationRequest {
  fullName: string
  email: string
  phone?: string
  travelDate?: string
  pickupTime: string
  pickupLocation: string
  dropoffLocation: string
  travelers: number
  message?: string
  packageId: string
  availabilitySlotId?: string
  amount: number
  currency: string
}

export interface TilopaySdkSession {
  accessToken: string
  apiKey: string
  expiresIn: string | number
}

export interface PaymentVerificationResult {
  // 'pending': Tilopay has no final answer yet (e.g. awaiting bank
  // authorization); a scheduled server job keeps checking it.
  status: ReservationStatus
  message: string
  transactionId?: string
}
