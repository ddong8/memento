"use client";

import styles from "./Landing.module.css";
import { BootstrapBlock } from "./BootstrapBlock";
import { DesktopBlock } from "./DesktopBlock";
import { Features } from "./Features";
import { Footer } from "./Footer";
import { Hero } from "./Hero";
import { HowItWorks } from "./HowItWorks";
import { InstallBlock } from "./InstallBlock";
import { LandingNav } from "./LandingNav";
import { PromoVideoBlock } from "./PromoVideoBlock";
import { ToolMatrix } from "./ToolMatrix";
import { WorkbenchBlock } from "./WorkbenchBlock";

export function Landing() {
  return (
    <div className={styles.page}>
      <LandingNav />
      <Hero />
      <PromoVideoBlock />
      <Features />
      <WorkbenchBlock />
      <ToolMatrix />
      <HowItWorks />
      <DesktopBlock />
      <BootstrapBlock />
      <InstallBlock />
      <Footer />
    </div>
  );
}
