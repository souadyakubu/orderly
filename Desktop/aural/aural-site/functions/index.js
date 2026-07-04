const { onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const corsMiddleware = require("cors");
const Stripe = require("stripe");

admin.initializeApp();

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const formspreeEndpoint = process.env.FORMSPREE_ENDPOINT || "https://formspree.io/f/mzdeddrn";
const canonicalSiteUrl = process.env.SITE_URL || "https://auralconcierge.com";
const allowedOrigins = new Set(
    [
        canonicalSiteUrl,
        "https://auralconcierge.com",
        "https://www.auralconcierge.com",
        "https://aural-1ae1a.web.app",
        "https://aural-1ae1a.firebaseapp.com",
        "http://localhost:5000",
        "http://localhost:5001",
        "http://127.0.0.1:5000",
        "http://127.0.0.1:5001",
        ...(process.env.ALLOWED_ORIGINS || "").split(","),
    ]
        .map((origin) => origin.trim().replace(/\/$/, ""))
        .filter(Boolean)
);
const cors = corsMiddleware({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin.trim().replace(/\/$/, ""))) {
            callback(null, true);
            return;
        }

        callback(null, false);
    },
});

if (!stripeSecretKey) {
    logger.warn("Missing STRIPE_SECRET_KEY environment variable.");
}

function getStripe() {
    if (!stripeSecretKey) {
        throw new Error("Missing STRIPE_SECRET_KEY environment variable.");
    }

    return new Stripe(stripeSecretKey, {
        apiVersion: "2025-02-24.acacia",
    });
}

function getCheckoutOrigin(req) {
    const requestOrigin = (req.headers.origin || "").trim().replace(/\/$/, "");

    if (requestOrigin && allowedOrigins.has(requestOrigin)) {
        return requestOrigin;
    }

    return canonicalSiteUrl.replace(/\/$/, "");
}

async function sendPaidBookingToFormspree(session, booking) {
    if (!formspreeEndpoint) {
        logger.warn("Missing FORMSPREE_ENDPOINT environment variable.");
        return false;
    }

    const form = new URLSearchParams({
        request_id: booking.requestId || session.metadata?.requestId || "",
        checkout_session_id: session.id || "",
        payment_status: session.payment_status || "",
        program_selected: booking.program || session.metadata?.program || "",
        program_amount: String(booking.amount || session.amount_total || ""),
        name: booking.name || session.customer_details?.name || "",
        email: booking.email || session.customer_details?.email || session.customer_email || "",
        phone: booking.phone || "",
        address: booking.address || "",
        preferred_date: booking.preferredDate || "",
        preferred_time: booking.preferredTime || "",
        notes: booking.notes || "",
        page: booking.pageUrl || "",
        submitted_at: new Date().toISOString(),
    });

    const response = await fetch(formspreeEndpoint, {
        method: "POST",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form,
    });

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`Formspree submission failed with ${response.status}: ${text}`);
    }

    return true;
}

function truncateMetadataValue(value, maxLength = 450) {
    return String(value || "").slice(0, maxLength);
}

function getBookingFromSession(session) {
    return {
        requestId: session.metadata?.requestId || "",
        program: session.metadata?.program || "",
        amount: Number(session.metadata?.amount || session.amount_total || 0),
        name: session.metadata?.name || session.customer_details?.name || "",
        email: session.metadata?.email || session.customer_details?.email || session.customer_email || "",
        phone: session.metadata?.phone || "",
        address: session.metadata?.address || "",
        preferredDate: session.metadata?.preferredDate || "",
        preferredTime: session.metadata?.preferredTime || "",
        notes: session.metadata?.notes || "",
        pageUrl: session.metadata?.pageUrl || "",
    };
}

async function markFormspreeSent(session) {
    await getStripe().checkout.sessions.update(session.id, {
        metadata: {
            ...(session.metadata || {}),
            formspreeSent: "true",
            formspreeSentAt: new Date().toISOString(),
        },
    });
}

const ALLOWED_PROGRAMS = {
    "Private Intro Session": {
        amount: 49500,
        name: "AURAL Private Intro Session",
        description: "Guided 30-minute in-home intro session",
    },
    "7-Day Home Program": {
        amount: 99900,
        name: "AURAL 7-Day Home Program",
        description: "7-day in-home red-light concierge placement",
    },
    "30-Day Home Program": {
        amount: 375000,
        name: "AURAL 30-Day Home Program",
        description: "30-day in-home red-light concierge placement",
    },
};

exports.createCheckoutSession = onRequest({ region: "us-central1" }, async (req, res) => {
    cors(req, res, async () => {
        try {
            if (req.method !== "POST") {
                return res.status(405).send("Method Not Allowed");
            }

            if (!stripeSecretKey) {
                return res.status(500).send("Payment is not configured.");
            }

            const {
                requestId,
                name,
                email,
                phone,
                address,
                date,
                time,
                notes,
                program,
                amount,
                pageUrl,
            } = req.body || {};

            if (!program || !ALLOWED_PROGRAMS[program]) {
                return res.status(400).send("Invalid program.");
            }

            const serverProgram = ALLOWED_PROGRAMS[program];

            // Never trust amount from the client
            if (Number(amount) !== serverProgram.amount) {
                return res.status(400).send("Amount mismatch.");
            }

            if (!name || !email || !phone || !address) {
                return res.status(400).send("Missing required booking details.");
            }

            const origin = getCheckoutOrigin(req);

            const session = await getStripe().checkout.sessions.create({
                mode: "payment",
                success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${origin}/cancel.html`,
                customer_email: email,
                payment_method_types: ["card"],
                billing_address_collection: "auto",
                line_items: [
                    {
                        quantity: 1,
                        price_data: {
                            currency: "usd",
                            unit_amount: serverProgram.amount,
                            product_data: {
                                name: serverProgram.name,
                                description: serverProgram.description,
                            },
                        },
                    },
                ],
                metadata: {
                    requestId: requestId || "",
                    program: program || "",
                    amount: String(serverProgram.amount),
                    name: truncateMetadataValue(name),
                    email: truncateMetadataValue(email),
                    phone: truncateMetadataValue(phone),
                    address: truncateMetadataValue(address),
                    preferredDate: truncateMetadataValue(date),
                    preferredTime: truncateMetadataValue(time),
                    notes: truncateMetadataValue(notes),
                    pageUrl: truncateMetadataValue(pageUrl),
                },
            });

            try {
                await admin.firestore().collection("bookings").doc(session.id).set({
                    requestId: requestId || null,
                    status: "checkout_created",
                    checkoutSessionId: session.id,
                    program,
                    amount: serverProgram.amount,
                    name,
                    email,
                    phone,
                    address,
                    preferredDate: date || null,
                    preferredTime: time || null,
                    notes: notes || null,
                    pageUrl: pageUrl || null,
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                });
            } catch (firestoreError) {
                logger.warn("Booking was not saved to Firestore; continuing to checkout.", firestoreError);
            }

            return res.status(200).json({
                id: session.id,
                url: session.url,
            });
        } catch (err) {
            logger.error("createCheckoutSession error", err);
            return res.status(500).send("Unable to create checkout session.");
        }
    });
});

exports.confirmCheckoutSession = onRequest({ region: "us-central1" }, async (req, res) => {
    cors(req, res, async () => {
        try {
            if (req.method !== "POST") {
                return res.status(405).send("Method Not Allowed");
            }

            if (!stripeSecretKey) {
                return res.status(500).send("Payment is not configured.");
            }

            const { sessionId } = req.body || {};
            if (!sessionId || typeof sessionId !== "string" || !sessionId.startsWith("cs_")) {
                return res.status(400).send("Invalid checkout session.");
            }

            const session = await getStripe().checkout.sessions.retrieve(sessionId);
            if (session.payment_status !== "paid") {
                return res.status(409).json({
                    status: "not_paid",
                    paymentStatus: session.payment_status || null,
                });
            }

            if (session.metadata?.formspreeSent === "true") {
                return res.status(200).json({
                    status: "already_sent",
                    paymentStatus: session.payment_status,
                });
            }

            const sentToFormspree = await sendPaidBookingToFormspree(session, getBookingFromSession(session));
            await markFormspreeSent(session);

            return res.status(200).json({
                status: sentToFormspree ? "sent" : "skipped",
                paymentStatus: session.payment_status,
            });
        } catch (err) {
            logger.error("confirmCheckoutSession error", err);
            return res.status(500).send("Unable to confirm checkout session.");
        }
    });
});

exports.stripeWebhook = onRequest({ region: "us-central1" }, async (req, res) => {
    try {
        if (req.method !== "POST") {
            return res.status(405).send("Method Not Allowed");
        }

        if (!stripeSecretKey || !stripeWebhookSecret) {
            return res.status(500).send("Webhook is not configured.");
        }

        const signature = req.headers["stripe-signature"];
        if (!signature) {
            return res.status(400).send("Missing Stripe signature.");
        }

        let event;
        try {
            event = getStripe().webhooks.constructEvent(req.rawBody, signature, stripeWebhookSecret);
        } catch (err) {
            logger.error("Webhook signature verification failed", err);
            return res.status(400).send("Webhook signature verification failed.");
        }

        if (event.type === "checkout.session.completed") {
            const session = event.data.object;
            const bookingRef = admin.firestore().collection("bookings").doc(session.id);
            let booking = getBookingFromSession(session);
            const isPaid = session.payment_status === "paid";

            try {
                const bookingSnapshot = await bookingRef.get();
                if (bookingSnapshot.exists) {
                    booking = { ...booking, ...bookingSnapshot.data() };
                }

                await bookingRef.set(
                    {
                        status: isPaid ? "paid" : "checkout_completed_unpaid",
                        paymentStatus: session.payment_status || null,
                        customerEmail: session.customer_details?.email || session.customer_email || null,
                        customerName: session.customer_details?.name || null,
                        amountTotal: session.amount_total || null,
                        currency: session.currency || null,
                        metadata: session.metadata || {},
                        paidAt: admin.firestore.FieldValue.serverTimestamp(),
                    },
                    { merge: true }
                );
            } catch (firestoreError) {
                logger.warn("Checkout completion was not saved to Firestore; continuing webhook processing.", firestoreError);
            }

            if (isPaid && booking.formspreeStatus !== "sent" && session.metadata?.formspreeSent !== "true") {
                try {
                    const sentToFormspree = await sendPaidBookingToFormspree(session, booking);
                    await markFormspreeSent(session);
                    await bookingRef.set(
                        {
                            formspreeStatus: sentToFormspree ? "sent" : "skipped",
                            formspreeSentAt: sentToFormspree
                                ? admin.firestore.FieldValue.serverTimestamp()
                                : null,
                        },
                        { merge: true }
                    );
                } catch (err) {
                    logger.error("Formspree paid booking submission failed", err);
                    await bookingRef.set(
                        {
                            formspreeStatus: "failed",
                            formspreeError: err.message || "Unknown Formspree error",
                        },
                        { merge: true }
                    );
                }
            }

            if (!isPaid) {
                logger.warn("Checkout completed without paid status; Formspree not sent", {
                    sessionId: session.id,
                    paymentStatus: session.payment_status || null,
                });
            }

            logger.info("Checkout completed", {
                sessionId: session.id,
                requestId: session.metadata?.requestId || null,
                email: session.customer_details?.email || session.customer_email || null,
            });
        }

        return res.status(200).json({ received: true });
    } catch (err) {
        logger.error("stripeWebhook error", err);
        return res.status(500).send("Webhook handler failed.");
    }
});
