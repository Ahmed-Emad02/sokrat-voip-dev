        (function() {
            function initDongleMotion() {
                const simTray = document.getElementById("simTrayGroup");
                const topShell = document.getElementById("dongleTopGroup");
                const dongleLed = document.getElementById("dongleStatusLed");
                if (!simTray && !topShell && !dongleLed) return;

                let clock = 0;
                let last = 0;

                // World -> screen scale factors (empirical, matching iso projection)
                const SIM_SCREEN_X = -0.98; // world Y -> screen X (side-entry axis)
                const SIM_SCREEN_Y = 0.58;  // world Y -> screen Y
                const Z_SCREEN = 1.4;       // world Z -> screen Y (vertical)
                const CLOSED_TOP_DROP = 28.7; // original exploded shell -> seated shell

                function tick(now) {
                    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
                    last = now;
                    clock += dt;

                    // Full cycle: 9.0 seconds
                    // 0.0-1.0 : assembled (hold)
                    // 1.0-3.0 : disassembling (top shell rises, SIM tray extends)
                    // 3.0-5.0 : disassembled (hold)
                    // 5.0-7.0 : assembling (top shell lowers, SIM tray retracts)
                    // 7.0-9.0 : assembled (hold)
                    const t = clock % 9.0;

                    let assemble = 0; // 0 = assembled, 1 = fully disassembled
                    if (t < 1.0) {
                        assemble = 0;
                    } else if (t < 3.0) {
                        const p = (t - 1.0) / 2.0;
                        const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
                        assemble = ease;
                    } else if (t < 5.0) {
                        assemble = 1;
                    } else if (t < 7.0) {
                        const p = (t - 5.0) / 2.0;
                        const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
                        assemble = 1 - ease;
                    } else {
                        assemble = 0;
                    }

                    // The SVG artwork starts in an exploded pose. In the assembled state,
                    // drop the upper shell onto the lower housing; lift it back to its
                    // authored exploded height as disassembly progresses.
                    if (topShell) {
                        const dy = CLOSED_TOP_DROP * (1 - assemble);
                        topShell.setAttribute("transform", "translate(0 " + dy.toFixed(2) + ")");
                    }

                    // The SIM socket opens on the long side of the dongle. The card
                    // therefore follows the projected world-Y axis—not the dongle's
                    // longitudinal USB axis. Negative Y is the seated position.
                    const simOffset = -18.0 * (1 - assemble);
                    if (simTray) {
                        const dx = simOffset * SIM_SCREEN_X;
                        const dy = simOffset * SIM_SCREEN_Y;
                        simTray.setAttribute("transform", "translate(" + dx.toFixed(2) + " " + dy.toFixed(2) + ")");
                    }

                    // LED state transitions
                    if (dongleLed) {
                        if (assemble < 0.15) {
                            // Assembled & registered
                            dongleLed.style.fill = "#34d399";
                            dongleLed.style.filter = "drop-shadow(0 0 6px #10b981)";
                        } else if (assemble > 0.85) {
                            // Disassembled - amber idle
                            dongleLed.style.fill = "#f59e0b";
                            dongleLed.style.filter = "drop-shadow(0 0 4px #f59e0b)";
                        } else {
                            // Transitioning - blinking cyan
                            const blink = Math.sin(clock * 16) > 0;
                            dongleLed.style.fill = blink ? "#38bdf8" : "#0284c7";
                            dongleLed.style.filter = blink ? "drop-shadow(0 0 5px #38bdf8)" : "none";
                        }
                    }

                    requestAnimationFrame(tick);
                }

                requestAnimationFrame(tick);
            }

            if (document.readyState === "loading") {
                document.addEventListener("DOMContentLoaded", initDongleMotion);
            } else {
                initDongleMotion();
            }
        })();
    
