import { useEffect, type ComponentProps } from "react";
import NightMarketAccount from "./NightMarketAccount";
import NightMarketNotifications from "./NightMarketNotifications";
import "./settings-sections.css";

export default function SettingsSections({
  section,
  account,
  alerts,
}: {
  section: "account" | "notifications";
  account: ComponentProps<typeof NightMarketAccount>;
  alerts: ComponentProps<typeof NightMarketNotifications>;
}) {
  useEffect(() => {
    if (new URLSearchParams(location.hash.slice(1)).has("section"))
      document.getElementById(`settings-${section}`)?.scrollIntoView({ block: "start" });
  }, [section]);

  return (
    <div className="settings-sections">
      <nav className="settings-links" aria-label="Settings sections">
        <a
          href="#view=settings&section=account"
          aria-current={section === "account" ? "location" : undefined}
        >
          Account &amp; email
        </a>
        <a
          href="#view=settings&section=notifications"
          aria-current={section === "notifications" ? "location" : undefined}
        >
          Alerts
        </a>
      </nav>
      <section id="settings-account" className="account-workspace">
        <h2>Account &amp; email</h2>
        <NightMarketAccount {...account} />
      </section>
      <section id="settings-notifications" className="notifications-workspace">
        <h2>Alerts</h2>
        <NightMarketNotifications {...alerts} />
      </section>
    </div>
  );
}
