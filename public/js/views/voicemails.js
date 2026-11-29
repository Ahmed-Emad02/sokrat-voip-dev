        let currentVmTranscript = "";
        async function openVmTranscript(e, mailbox, wavFile) {
            if (e) e.stopPropagation();
            const modal = document.getElementById("vmTranscriptViewerModal");
            const textEl = document.getElementById("vmTranscriptText");
            const loadingEl = document.getElementById("vmTranscriptLoading");
            const metaEl = document.getElementById("vmTranscriptMeta");
            if (!modal) return;

            modal.classList.remove("invisible", "opacity-0");
            modal.classList.add("opacity-100");
            modal.style.pointerEvents = "auto";
            if (metaEl) metaEl.textContent = mailbox + " / " + wavFile;
            if (textEl) textEl.textContent = "";
            if (loadingEl) loadingEl.classList.remove("hidden");

            try {
                let res = await fetch("/api/transcripts/voicemail/" + encodeURIComponent(mailbox) + "/" + encodeURIComponent(wavFile));
                let data = await res.json();
                let tr = data && data.transcription;

                if (!tr || tr.status !== "completed" || !tr.transcript) {
                    await fetch("/api/transcripts/voicemail/" + encodeURIComponent(mailbox) + "/" + encodeURIComponent(wavFile) + "/transcribe", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" }
                    });

                    for (let i = 0; i < 15; i++) {
                        await new Promise(r => setTimeout(r, 2000));
                        res = await fetch("/api/transcripts/voicemail/" + encodeURIComponent(mailbox) + "/" + encodeURIComponent(wavFile));
                        data = await res.json();
                        tr = data && data.transcription;
                        if (tr && (tr.status === "completed" || tr.status === "failed")) break;
                    }
                }

                if (loadingEl) loadingEl.classList.add("hidden");
                if (tr && tr.status === "completed" && tr.transcript) {
                    currentVmTranscript = tr.transcript;
                    if (textEl) textEl.textContent = tr.transcript;
                } else if (tr && tr.status === "failed") {
                    if (textEl) textEl.textContent = tr.error_message || "Voicemail transcription failed.";
                } else {
                    if (textEl) textEl.textContent = "Voicemail is being transcribed. Please reopen shortly.";
                }
            } catch (err) {
                if (loadingEl) loadingEl.classList.add("hidden");
                if (textEl) textEl.textContent = "Error: " + err.message;
            }
        }
        function closeVmTranscriptModal() {
            const modal = document.getElementById("vmTranscriptViewerModal");
            if (!modal) return;
            modal.classList.add("invisible", "opacity-0");
            modal.classList.remove("opacity-100");
            modal.style.pointerEvents = "none";
        }
        function copyVmTranscript() {
            if (!currentVmTranscript) return;
            navigator.clipboard.writeText(currentVmTranscript).then(() => {
                const btn = document.getElementById("copyVmTranscriptBtnText");
                if (btn) {
                    const orig = btn.textContent;
                    btn.textContent = "Copied!";
                    setTimeout(() => { btn.textContent = orig; }, 1500);
                }
            });
        }
        window.openVmTranscript = openVmTranscript;
        window.closeVmTranscriptModal = closeVmTranscriptModal;
        window.copyVmTranscript = copyVmTranscript;
    
