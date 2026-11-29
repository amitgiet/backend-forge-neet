jest.mock('../../src/models/User', () => ({
    findById: jest.fn()
}));

jest.mock('../../src/models/Coupon', () => ({}));

jest.mock('../../src/models/SubscriptionPayment', () => ({
    create: jest.fn(),
    findOne: jest.fn()
}));

jest.mock('../../src/services/razorpay.service', () => ({
    createOrder: jest.fn(),
    verifyCheckoutSignature: jest.fn(),
    verifyWebhookSignature: jest.fn()
}));

jest.mock('../../src/services/pricing.service', () => ({
    getPricingBreakdown: jest.fn()
}));

jest.mock('../../src/services/referral.service', () => ({
    ensureReferralForUser: jest.fn(),
    validateReferralCode: jest.fn()
}));

jest.mock('../../src/services/webhookProcessor.service', () => ({
    processRazorpayWebhook: jest.fn()
}));

const billingController = require('../../src/controllers/billingController');
const User = require('../../src/models/User');
const SubscriptionPayment = require('../../src/models/SubscriptionPayment');
const { createOrder, verifyCheckoutSignature } = require('../../src/services/razorpay.service');
const { getPricingBreakdown } = require('../../src/services/pricing.service');
const referralService = require('../../src/services/referral.service');

describe('billingController Checkout & Verification', () => {
    let req;
    let res;
    let next;
    const originalRazorpayKeyId = process.env.RAZORPAY_KEY_ID;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.RAZORPAY_KEY_ID = 'rzp_test_checkout_123';
        req = {
            user: { _id: 'user_123' },
            body: {}
        };
        res = {
            status: jest.fn().mockReturnThis(),
            json: jest.fn()
        };
        next = jest.fn();
    });

    afterAll(() => {
        if (originalRazorpayKeyId === undefined) {
            delete process.env.RAZORPAY_KEY_ID;
        } else {
            process.env.RAZORPAY_KEY_ID = originalRazorpayKeyId;
        }
    });

    describe('initiateCheckout', () => {
        test('trims and uppercases couponCode, ignores whitespace-only referralCode, and returns checkout payload', async () => {
            req.body = {
                planCode: 'PRO_MONTHLY',
                couponCode: '  save20  ',
                referralCode: '   '
            };

            const mockUser = {
                _id: 'user_123',
                referredByCode: 'LOCKED1',
                save: jest.fn().mockResolvedValue(true)
            };
            User.findById.mockResolvedValue(mockUser);
            referralService.ensureReferralForUser.mockResolvedValue('MYREF1');
            getPricingBreakdown.mockResolvedValue({
                coupon: { code: 'SAVE20' },
                baseAmountPaise: 14900,
                discountAmountPaise: 2980,
                finalAmountPaise: 11920
            });
            referralService.validateReferralCode.mockResolvedValue({
                code: 'LOCKED1',
                ownerUserId: 'referrer_999'
            });
            createOrder.mockResolvedValue({
                id: 'order_rzp_001',
                amount: 11920,
                currency: 'INR'
            });
            SubscriptionPayment.create.mockResolvedValue({});

            await billingController.initiateCheckout(req, res, next);

            expect(getPricingBreakdown).toHaveBeenCalledWith({
                planCode: 'PRO_MONTHLY',
                couponCode: 'SAVE20',
                userId: 'user_123'
            });
            expect(referralService.validateReferralCode).toHaveBeenCalledWith({
                referralCode: 'LOCKED1',
                userId: 'user_123'
            });
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                success: true,
                keyId: 'rzp_test_checkout_123',
                checkout: {
                    keyId: 'rzp_test_checkout_123',
                    orderId: 'order_rzp_001',
                    amountPaise: 11920,
                    currency: 'INR'
                },
                pricing: expect.objectContaining({
                    couponApplied: 'SAVE20',
                    finalAmountPaise: 11920
                })
            }));
            expect(next).not.toHaveBeenCalled();
        });

        test('returns 500 cleanly if RAZORPAY_KEY_ID is absent', async () => {
            delete process.env.RAZORPAY_KEY_ID;
            req.body = { planCode: 'PRO_MONTHLY' };

            await billingController.initiateCheckout(req, res, next);

            expect(User.findById).not.toHaveBeenCalled();
            expect(createOrder).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'Payment gateway not configured'
            });
        });

        test('returns 400 on conflicting locked referral code', async () => {
            req.body = {
                planCode: 'PRO_MONTHLY',
                referralCode: '  other99  '
            };

            User.findById.mockResolvedValue({
                _id: 'user_123',
                referredByCode: 'LOCKED1'
            });
            referralService.ensureReferralForUser.mockResolvedValue('MYREF1');
            getPricingBreakdown.mockResolvedValue({
                coupon: null,
                baseAmountPaise: 14900,
                discountAmountPaise: 0,
                finalAmountPaise: 14900
            });

            await billingController.initiateCheckout(req, res, next);

            expect(createOrder).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'Referral code is already locked for this account'
            });
        });
    });

    describe('validateCoupon', () => {
        test('normalizes coupon code by trimming and uppercasing before pricing lookup', async () => {
            req.body = {
                code: '  save20  ',
                planCode: 'PRO_MONTHLY'
            };
            getPricingBreakdown.mockResolvedValue({
                coupon: { code: 'SAVE20' },
                baseAmountPaise: 14900,
                discountAmountPaise: 2980,
                finalAmountPaise: 11920
            });

            await billingController.validateCoupon(req, res, next);

            expect(getPricingBreakdown).toHaveBeenCalledWith({
                planCode: 'PRO_MONTHLY',
                couponCode: 'SAVE20',
                userId: 'user_123'
            });
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                success: true,
                pricing: expect.objectContaining({
                    couponApplied: 'SAVE20',
                    finalAmountPaise: 11920
                })
            }));
        });
    });

    describe('verifyCheckout', () => {
        test('returns 400 when any signature field is missing', async () => {
            req.body = {
                razorpay_order_id: 'order_123',
                razorpay_payment_id: 'pay_123'
            };

            await billingController.verifyCheckout(req, res, next);

            expect(verifyCheckoutSignature).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'Missing payment verification fields'
            });
        });

        test('returns 400 Invalid payment signature when verifyCheckoutSignature returns false', async () => {
            req.body = {
                razorpay_order_id: 'order_123',
                razorpay_payment_id: 'pay_123',
                razorpay_signature: 'forged_sig'
            };
            verifyCheckoutSignature.mockReturnValue(false);

            await billingController.verifyCheckout(req, res, next);

            expect(SubscriptionPayment.findOne).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'Invalid payment signature'
            });
        });

        test('returns 404 Payment order not found when order belongs to a different user', async () => {
            req.body = {
                razorpay_order_id: 'order_other_user',
                razorpay_payment_id: 'pay_123',
                razorpay_signature: 'valid_sig'
            };
            verifyCheckoutSignature.mockReturnValue(true);
            SubscriptionPayment.findOne.mockResolvedValue(null);

            await billingController.verifyCheckout(req, res, next);

            expect(SubscriptionPayment.findOne).toHaveBeenCalledWith({
                userId: 'user_123',
                razorpayOrderId: 'order_other_user'
            });
            expect(res.status).toHaveBeenCalledWith(404);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'Payment order not found'
            });
        });

        test('transitions created payment to pending_webhook_confirmation and saves razorpayPaymentId', async () => {
            req.body = {
                razorpay_order_id: 'order_123',
                razorpay_payment_id: 'pay_valid_456',
                razorpay_signature: 'valid_sig'
            };
            verifyCheckoutSignature.mockReturnValue(true);

            const mockPaymentDoc = {
                userId: 'user_123',
                razorpayOrderId: 'order_123',
                status: 'created',
                razorpayPaymentId: null,
                save: jest.fn().mockResolvedValue(true)
            };
            SubscriptionPayment.findOne.mockResolvedValue(mockPaymentDoc);

            await billingController.verifyCheckout(req, res, next);

            expect(mockPaymentDoc.status).toBe('pending_webhook_confirmation');
            expect(mockPaymentDoc.razorpayPaymentId).toBe('pay_valid_456');
            expect(mockPaymentDoc.save).toHaveBeenCalledTimes(1);
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.json).toHaveBeenCalledWith({
                success: true,
                message: 'Payment verification accepted. Awaiting confirmation.'
            });
        });
    });
});
