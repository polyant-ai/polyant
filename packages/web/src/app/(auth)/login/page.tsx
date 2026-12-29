// SPDX-License-Identifier: AGPL-3.0-or-later

import { Suspense } from "react";
import { internalSecret } from "@/lib/internal-secret";
import { LoginFormClient } from "./login-form-client";

/** Read at request time: the secret is set on the running container, not at build time. */
export const dynamic = "force-dynamic";

/** Server entry for the login page. The form is offered only when a password can be checked. */
export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginFormClient credentialsEnabled={internalSecret() !== undefined} />
    </Suspense>
  );
}
