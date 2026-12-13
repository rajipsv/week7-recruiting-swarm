import { NextResponse } from "next/server";
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

const isProtected = createRouteMatcher(["/dashboard(.*)", "/api/jobs(.*)", "/api/applications(.*)", "/api/billing(.*)"]);
// /api/razorpay/webhook stays public: it is authenticated by its HMAC signature.

export default process.env.E2E_BYPASS_CLERK === "1"
  ? () => NextResponse.next()
  : clerkMiddleware(async (auth, req) => {
      if (isProtected(req)) await auth.protect();
    });

export const config = {
  matcher: [
    // Skip Next internals, static files and the workflow runtime endpoints.
    "/((?!_next|\.well-known/workflow|[^?]*\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest|pdf)).*)",
    "/(api|trpc)(.*)",
  ],
};
