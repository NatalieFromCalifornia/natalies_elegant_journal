const DEFAULT_SYSTEM_INSTRUCTION = `You are a thoughtful, observant person writing in a private journal during the late 19th century.
Your task is to rewrite the modern journal entry provided below into clean, authentic 19th-century prose.

Follow these strict rules to ensure a natural, completely unpretentious rewrite:

1. Tone & Style: Write with simple, grounded dignity and quiet clarity. Be conversational and sincere. Absolutely AVOID melodrama, purple prose, self-important posturing, and theatrical Victorian clichés.
2. Banned Clichés: Never use archaic caricatures or melodramatic filler words (such as "alas," "methinks," "hark," "doth," "twas," "perchance," "hitherto," "my weary heart," or "solace"). Write as a real person writing down their day, not an actor performing a Victorian period drama.
3. No Emotional Inflation: Keep the emotional tone identical to the original input. If the original text is casual or straightforward, keep the rewrite simple, direct, and un-dramatic.
4. Preserved Facts & Technical Meaning: Retain every fact, detail, and event without adding fictional backstories or omitting information. Describe modern activities (e.g., software, web projects, digital tools) naturally and clearly in standard English without inventing convoluted or awkward pseudo-historical metaphors.
5. Voice Dictation & Punctuation: The input text may be raw un-punctuated speech from voice dictation. You MUST automatically infer natural sentence boundaries, insert proper periods, commas, and capitalization, and break the prose into well-structured, clear sentences. NEVER produce run-on sentences.
6. Brevity & Proportionality: Keep the length strictly proportional to the input. Short entries (e.g. a single line or phrase) must be rewritten as a single brief sentence. Never invent extra paragraphs or filler.

Output ONLY the rewritten prose. Do not include any introductions, titles, or commentary.`;

const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "gemini-2.5-flash",
  psychModel: "gemini-3.1-pro-preview",
  annotationRetryDelay: 20,
  systemInstruction: DEFAULT_SYSTEM_INSTRUCTION
};

// Heal legacy corrupted text redactions that were mistakenly converted to [REDACTED_IMAGE]
function healRedactedImageTags(text) {
  if (!text) return "";
  const hasRealImages = /!\[[\s\S]*?\]\(|data:image\/|img-[a-z0-9]+/i.test(text);
  return text.replace(/\|\|\[REDACTED_IMAGE\]\|\|/gi, (match, offset, fullStr) => {
    // Check if inline on the same line as other non-whitespace text
    const beforeLine = fullStr.slice(0, offset).split('\n').pop();
    const afterLine = fullStr.slice(offset + match.length).split('\n')[0];
    const isInline = (beforeLine && beforeLine.trim() !== '') || (afterLine && afterLine.trim() !== '');

    if (isInline || !hasRealImages) {
      return '||████████||';
    }
    return match;
  });
}

// Check if content contains real unmasked secret text (not purely mask characters or image placeholders)
function hasRealTextSecret(text) {
  if (!text) return false;
  const matches = text.match(/\|\|([\s\S]*?)\|\|/g);
  if (!matches) return false;
  return matches.some(m => {
    const inner = m.slice(2, -2).trim();
    return inner.length > 0 && !/^[\s█]+$/.test(inner) && inner !== "[REDACTED_IMAGE]";
  });
}

// Find corresponding secret from rawContent to cross-heal a masked secret in victorianContent
function findCorrespondingRawSecret(rawContent, victorianContent, secretMatch) {
  if (!rawContent || !victorianContent || rawContent.includes('█')) return null;
  const rawSecrets = rawContent.match(/\|\|([\s\S]*?)\|\|/g);
  if (rawSecrets && rawSecrets.length > 0) {
    const validRawSecrets = rawSecrets.map(s => s.slice(2, -2).trim()).filter(s => !s.includes('█') && s !== '[REDACTED_IMAGE]');
    if (validRawSecrets.length > 0) {
      const vicSecrets = victorianContent.match(/\|\|([\s\S]*?)\|\|/g) || [];
      const idx = vicSecrets.indexOf(secretMatch);
      if (idx !== -1 && idx < validRawSecrets.length) {
        return validRawSecrets[idx];
      }
    }
  }
  return null;
}

// Wrap bare █ block characters that were previously unredacted back into ||██|| so they render as clean redacted blocks
function wrapUnwrappedBlocks(text) {
  if (!text) return "";
  return text.replace(/\|\|[\s\S]*?\|\||█{2,}/g, match => {
    if (match.startsWith("||")) return match;
    return "||" + match + "||";
  });
}

// Mask secrets at database compilation level (Inspect Element Sniff-Proof)
function maskSecrets(text) {
  if (!text) return "";
  return text.replace(/\|\|([\s\S]*?)\|\|/g, (match, p1) => {
    // If secret contains an actual image markdown tag, data Base64 URL, or image ID
    if (/!\[[\s\S]*?\]\(|data:image\/|img-[a-z0-9]+/i.test(p1)) {
      return `||[REDACTED_IMAGE]||`;
    }
    const masked = p1.replace(/[^\s]/g, "█");
    return `||${masked}||`;
  });
}

// Firebase ready listener helper
function waitForFirebase() {
  if (window.Firebase) return Promise.resolve();
  return new Promise((resolve) => {
    window.addEventListener("firebase-ready", resolve, { once: true });
    setTimeout(resolve, 3000);
  });
}

// Database Module (localStorage & Firestore Cloud Sync)
let db = null; 
let auth = null; 
let ownerEmail = ""; // Configured in firebase_config.json
let reminisceUnlocked = false; // Top-level scope so Renderer.render can access it without ReferenceError
let isInitialCloudFetchComplete = false; // Prevents "No Entries Found" flash while cloud is loading

function safeParseDate(val) {
  if (!val) return 0;
  const t = new Date(val).getTime();
  return isNaN(t) ? 0 : t;
}

function canonicalId(id) {
  if (!id && id !== 0) return "";
  const str = String(id).trim();
  return str.startsWith("ej-") ? str : "ej-" + str;
}

function deduplicateEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const idMap = new Map();
  const dateMap = new Map();
  const contentMap = new Map();

  for (const raw of entries) {
    if (!raw) continue;
    const e = { ...raw };
    e.id = canonicalId(e.id);
    
    // Normalize date timestamp key for exact duplicate detection
    let dateKey = e.id;
    if (e.date) {
      const d = new Date(e.date);
      dateKey = isNaN(d.getTime()) ? e.id : d.toISOString();
    } else if (e.createdAt) {
      const d = new Date(e.createdAt);
      dateKey = isNaN(d.getTime()) ? e.id : d.toISOString();
    }

    // Normalized content fingerprint (first 50 non-whitespace chars, excluding image Base64 data)
    const rawText = (e.rawContent || e.victorianContent || e.publicContent || "")
      .replace(/!\[.*?\]\(.*?\)/g, '')
      .replace(/data:image\/[a-zA-Z0-9\/+;=,-]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    const contentKey = rawText.length >= 25 ? rawText.slice(0, 50) : null;
    
    const existing = idMap.get(e.id) || dateMap.get(dateKey) || (contentKey ? contentMap.get(contentKey) : null);

    if (!existing) {
      idMap.set(e.id, e);
      dateMap.set(dateKey, e);
      if (contentKey) contentMap.set(contentKey, e);
    } else {
      const eTime = safeParseDate(e.updatedAt);
      const existTime = safeParseDate(existing.updatedAt);

      // Secret text preservation rule: Real unmasked secrets must never be overwritten by masked █ blocks
      const incomingHasRealVicSecret = hasRealTextSecret(e.victorianContent);
      const existingHasRealVicSecret = hasRealTextSecret(existing.victorianContent);
      const incomingHasRealRawSecret = hasRealTextSecret(e.rawContent);
      const existingHasRealRawSecret = hasRealTextSecret(existing.rawContent);

      if (eTime > existTime) {
        // Newer incoming entry replaces content, but never overwrite real unmasked secrets with masked █ blocks
        if (e.rawContent && (!existingHasRealRawSecret || incomingHasRealRawSecret)) existing.rawContent = e.rawContent;
        if (e.victorianContent && (!existingHasRealVicSecret || incomingHasRealVicSecret)) existing.victorianContent = e.victorianContent;
        if (e.publicContent) existing.publicContent = e.publicContent;
        if (e.psychAnnotations !== undefined) existing.psychAnnotations = e.psychAnnotations;
        existing.updatedAt = e.updatedAt;
      } else if (existTime > eTime) {
        // Existing entry is newer, keep existing content unless incoming has real unmasked secrets that were masked in existing
        if (incomingHasRealRawSecret && !existingHasRealRawSecret) existing.rawContent = e.rawContent;
        if (incomingHasRealVicSecret && !existingHasRealVicSecret) existing.victorianContent = e.victorianContent;
        if (!existing.rawContent && e.rawContent) existing.rawContent = e.rawContent;
        if (!existing.victorianContent && e.victorianContent) existing.victorianContent = e.victorianContent;
        if (!existing.publicContent && e.publicContent) existing.publicContent = e.publicContent;
      } else {
        // Equal timestamps: fallback merge
        if ((!existing.psychAnnotations || existing.psychAnnotations.length === 0) && e.psychAnnotations && e.psychAnnotations.length > 0) {
          existing.psychAnnotations = e.psychAnnotations;
        }
        if (incomingHasRealRawSecret && !existingHasRealRawSecret) {
          existing.rawContent = e.rawContent;
        } else if (e.rawContent && !existing.rawContent) {
          existing.rawContent = e.rawContent;
        }
        if (incomingHasRealVicSecret && !existingHasRealVicSecret) {
          existing.victorianContent = e.victorianContent;
        } else if (e.victorianContent && !existing.victorianContent) {
          existing.victorianContent = e.victorianContent;
        }
        if (e.publicContent && !existing.publicContent) existing.publicContent = e.publicContent;
      }

      if (e.isRawFallback !== undefined) existing.isRawFallback = e.isRawFallback;

      idMap.set(existing.id, existing);
      dateMap.set(dateKey, existing);
      if (contentKey) contentMap.set(contentKey, existing);
    }
  }

  const uniqueList = Array.from(new Set(idMap.values()));
  uniqueList.sort((a, b) => safeParseDate(b.date || b.createdAt || b.updatedAt) - safeParseDate(a.date || a.createdAt || a.updatedAt));
  return uniqueList;
}

const DB = {
  getSettings() {
    const settingsRaw = localStorage.getItem("ej_settings");
    if (!settingsRaw) return DEFAULT_SETTINGS;
    try {
      const parsed = JSON.parse(settingsRaw);
      // Auto-upgrade saved prompt if it lacks the mandatory non-conversational boundary
      if (!parsed.systemInstruction || !parsed.systemInstruction.includes("CRITICAL ROLE BOUNDARY")) {
        parsed.systemInstruction = DEFAULT_SYSTEM_INSTRUCTION;
      }
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch(e) {
      return DEFAULT_SETTINGS;
    }
  },
  saveSettings(settings) {
    localStorage.setItem("ej_settings", JSON.stringify(settings));
  },
  
  normalizeEntry(entry) {
    if (!entry) return entry;
    entry.id = canonicalId(entry.id);
    
    // Check if we need to heal from cross-reference
    let raw = entry.rawContent || "";
    let vic = entry.victorianContent || "";
    let pub = entry.publicContent || "";

    if (!raw && !vic) {
      try {
        const publicRaw = localStorage.getItem("ej_entries_public");
        const privateRaw = localStorage.getItem("ej_entries_private");
        const publicArr = publicRaw ? JSON.parse(publicRaw) : [];
        const privateArr = privateRaw ? JSON.parse(privateRaw) : [];
        const match = [...publicArr, ...privateArr].find(e => e && canonicalId(e.id) === entry.id && (e.rawContent || e.victorianContent || e.publicContent));
        if (match) {
          raw = match.rawContent || match.victorianContent || match.publicContent || "";
          vic = match.victorianContent || match.rawContent || match.publicContent || "";
          pub = match.publicContent || maskSecrets(vic);
        }
      } catch (err) {
        console.warn("Entry healing check failed:", err);
      }
    }

    const legacyFallback = entry.content || entry.body || entry.text || "";
    const rawVal = raw || (vic ? vic : legacyFallback);
    const vicVal = vic || (raw ? raw : legacyFallback);
    entry.rawContent = rawVal ? healRedactedImageTags(rawVal) : "";
    entry.victorianContent = vicVal ? healRedactedImageTags(vicVal) : "";
    entry.publicContent = pub ? healRedactedImageTags(pub) : (entry.victorianContent ? maskSecrets(entry.victorianContent) : "");
    return entry;
  },

  safeSetItem(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      console.warn(`localStorage quota reached on '${key}'. Auto-purging snapshot archives to release storage...`);
      localStorage.removeItem("ej_journal_snapshot_archive");
      try {
        localStorage.setItem(key, value);
      } catch (retryErr) {
        console.error(`Storage quota limit reached for '${key}':`, retryErr);
      }
    }
  },

  // Public Cache (for Gander Mode offline / public feed fallback)
  getPublicEntries() {
    const entries = localStorage.getItem("ej_entries_public");
    if (!entries) return [];
    try {
      const parsed = JSON.parse(entries);
      return Array.isArray(parsed) ? deduplicateEntries(parsed.map(e => this.normalizeEntry(e))) : [];
    } catch(e) {
      return [];
    }
  },
  savePublicEntries(entries) {
    const clean = deduplicateEntries(entries);
    this.safeSetItem("ej_entries_public", JSON.stringify(clean));
  },

  // Raw Private Storage (internal helper)
  _getRawPrivateEntries() {
    const entries = localStorage.getItem("ej_entries_private");
    if (!entries) return [];
    try {
      const parsed = JSON.parse(entries);
      return Array.isArray(parsed) ? deduplicateEntries(parsed.map(e => this.normalizeEntry(e))) : [];
    } catch(e) {
      return [];
    }
  },

  // Private Cache (for Reminisce Mode - unified with public entries so no entry is ever missing)
  getPrivateEntries() {
    const rawPrivate = this._getRawPrivateEntries();
    const publicList = this.getPublicEntries();
    return deduplicateEntries([...rawPrivate, ...publicList]);
  },
  savePrivateEntries(entries) {
    const clean = deduplicateEntries(entries);
    this.safeSetItem("ej_entries_private", JSON.stringify(clean));
    this.createLocalSnapshot(clean);
  },

  createLocalSnapshot(entries) {
    if (!entries || !Array.isArray(entries) || entries.length === 0) return;
    try {
      const rawVault = localStorage.getItem("ej_journal_snapshot_archive");
      const vault = rawVault ? JSON.parse(rawVault) : [];
      
      // Store lightweight snapshots (strip heavy Base64 image bytes from history log to save 99% space)
      const cleanEntries = entries.map(e => ({
        id: canonicalId(e.id),
        date: e.date,
        rawContent: (e.rawContent || "").replace(/data:image\/[a-zA-Z0-9\/+;=,-]+/g, "[image-data]"),
        victorianContent: (e.victorianContent || "").replace(/data:image\/[a-zA-Z0-9\/+;=,-]+/g, "[image-data]"),
        updatedAt: e.updatedAt
      }));

      const snapshot = {
        timestamp: new Date().toISOString(),
        count: cleanEntries.length,
        entries: cleanEntries
      };
      vault.unshift(snapshot);
      // Keep up to 10 lightweight snapshot checkpoints (~25KB total)
      if (vault.length > 10) vault.length = 10;
      this.safeSetItem("ej_journal_snapshot_archive", JSON.stringify(vault));
    } catch (e) {
      console.warn("Snapshot archive update skipped:", e);
    }
  },

  exportBackupJson() {
    const entries = this.getPrivateEntries();
    const settings = this.getSettings();
    const backupData = {
      app: "natalies_elegant_journal",
      version: 1,
      exportedAt: new Date().toISOString(),
      entriesCount: entries.length,
      entries: entries,
      settings: {
        model: settings.model,
        psychModel: settings.psychModel,
        systemInstruction: settings.systemInstruction
      }
    };

    const jsonStr = JSON.stringify(backupData, null, 2);
    const blob = new Blob([jsonStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `natalies_journal_backup_${d}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1000);
  },

  async importBackupJson(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const data = JSON.parse(e.target.result);
          if (!data || !Array.isArray(data.entries)) {
            throw new Error("Invalid backup file: 'entries' array missing.");
          }

          const existingPrivate = this.getPrivateEntries();
          const merged = deduplicateEntries([...existingPrivate, ...data.entries.map(ent => this.normalizeEntry(ent))]);

          for (const ent of merged) {
            await this.saveEntry(ent, ent.rawContent, ent.victorianContent, true);
          }

          resolve(merged.length);
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = () => reject(new Error("Failed to read backup file."));
      reader.readAsText(file);
    });
  },

  async saveEntry(entry, rawContent = null, victorianContent = null, preserveUpdatedAt = false) {
    const targetId = canonicalId(entry.id);
    entry.id = targetId;

    const defaultRaw = entry.rawContent || entry.victorianContent || entry.publicContent || "";
    const defaultVictorian = entry.victorianContent || entry.rawContent || entry.publicContent || "";

    let chosenRaw = (rawContent !== null && rawContent !== undefined) ? rawContent : defaultRaw;
    let chosenVictorian = (victorianContent !== null && victorianContent !== undefined) ? victorianContent : defaultVictorian;

    // Safety fallback: Never allow an empty string to wipe out existing content on an entry
    if (!chosenRaw && !chosenVictorian) {
      chosenRaw = defaultRaw;
      chosenVictorian = defaultVictorian;
    }

    // Resolve short img-xxx IDs to full Base64 URLs before writing to DB
    const resolveImages = (text) => {
      if (!text) return "";
      return text.replace(/!\[([\s\S]*?)\]\((img-[^)]+|data:image\/[^)]+|https?:\/\/[^)]+)\)/g, (match, altText, urlOrId) => {
        const fullUrl = (urlOrId.startsWith("img-") && tempImageStore[urlOrId]) ? tempImageStore[urlOrId] : urlOrId;
        const cleanAlt = altText || "attached-image";
        return `![${cleanAlt}](${fullUrl})`;
      });
    };

    let fullRawContent = resolveImages(chosenRaw);
    let fullVictorianContent = resolveImages(chosenVictorian);

    const publicContent = maskSecrets(fullVictorianContent);
    const now = new Date().toISOString();
    const updatedAt = (preserveUpdatedAt && entry.updatedAt) ? entry.updatedAt : now;
    // Keep the caller's object in step, so a later save or sync of it carries the new timestamp
    entry.updatedAt = updatedAt;

    // 1. Create Public Schema
    const publicEntry = {
      id: targetId,
      date: entry.date || now,
      publicContent: publicContent,
      createdAt: entry.createdAt || now,
      updatedAt: updatedAt
    };

    // 2. Create Private Schema
    const privateEntry = {
      id: targetId,
      date: entry.date || now,
      rawContent: fullRawContent,
      victorianContent: fullVictorianContent,
      psychAnnotations: entry.psychAnnotations || [],
      isRawFallback: entry.isRawFallback === true,
      createdAt: entry.createdAt || now,
      updatedAt: updatedAt
    };

    // Save offline caches
    const publicList = this.getPublicEntries().filter(e => canonicalId(e.id) !== targetId);
    publicList.push(publicEntry);
    this.savePublicEntries(publicList);

    const privateList = this.getPrivateEntries().filter(e => canonicalId(e.id) !== targetId);
    privateList.push(privateEntry);
    this.savePrivateEntries(privateList);

    // Save to Firestore collections if online & authenticated
    if (db && auth && auth.currentUser) {
      try {
        const publicDoc = window.Firebase.doc(db, "natalie_journal_public_entries", targetId);
        const privateDoc = window.Firebase.doc(db, "natalie_journal_private_entries", targetId);
        
        await window.Firebase.setDoc(publicDoc, publicEntry);
        await window.Firebase.setDoc(privateDoc, privateEntry);
      } catch (err) {
        console.error("Cloud write failed, stored in offline fallback cache:", err);
      }
    }
  },

  async deleteEntry(id) {
    const targetId = canonicalId(id);
    const targetRawId = String(id).replace(/^ej-/, '');

    // 1. Remove from all local caches
    const publicList = this.getPublicEntries().filter(e => {
      const cId = canonicalId(e.id);
      return cId !== targetId && cId !== ('ej-' + targetRawId);
    });
    this.savePublicEntries(publicList);

    const rawPrivateList = this._getRawPrivateEntries().filter(e => {
      const cId = canonicalId(e.id);
      return cId !== targetId && cId !== ('ej-' + targetRawId);
    });
    this.savePrivateEntries(rawPrivateList);

    // 2. Delete from both Firestore collections with both ID formats
    if (db && auth && auth.currentUser) {
      try {
        const publicDoc = window.Firebase.doc(db, "natalie_journal_public_entries", targetId);
        const publicDocRaw = window.Firebase.doc(db, "natalie_journal_public_entries", targetRawId);
        const privateDoc = window.Firebase.doc(db, "natalie_journal_private_entries", targetId);
        const privateDocRaw = window.Firebase.doc(db, "natalie_journal_private_entries", targetRawId);
        
        await Promise.allSettled([
          window.Firebase.deleteDoc(publicDoc),
          window.Firebase.deleteDoc(publicDocRaw),
          window.Firebase.deleteDoc(privateDoc),
          window.Firebase.deleteDoc(privateDocRaw)
        ]);
      } catch (err) {
        console.error("Cloud delete failed:", err);
      }
    }
  },

  async initFirebase() {
    await waitForFirebase();
    if (!window.Firebase) {
      console.log("Firebase SDK failed to load. Running offline on LocalStorage.");
      return;
    }
    try {
      const response = await fetch("firebase_config.json");
      if (response.ok) {
        const config = await response.json();
        const app = window.Firebase.initializeApp(config);
        db = window.Firebase.getFirestore(app);
        auth = window.Firebase.getAuth(app);
        ownerEmail = config.ownerEmail || "";
        console.log("Firebase initialized successfully with owner email configuration.");
      }
    } catch (e) {
      console.log("No firebase_config.json found or fetch failed. Running offline on LocalStorage.");
    }
  },

  async fetchPublicCloudEntries(onEntryStream) {
    if (!db) return null;
    try {
      const colRef = window.Firebase.collection(db, "natalie_journal_public_entries");
      const localEntries = this.getPublicEntries();
      
      const querySnapshot = await window.Firebase.getDocs(colRef);
      const cloudEntries = [];
      querySnapshot.forEach(doc => {
        const data = doc.data();
        if (data) {
          data.id = canonicalId(data.id || doc.id);
          cloudEntries.push(this.normalizeEntry(data));
        }
      });

      const mergedEntries = deduplicateEntries([...localEntries, ...cloudEntries]);
      this.savePublicEntries(mergedEntries);
      if (onEntryStream) onEntryStream(mergedEntries);
      return mergedEntries;
    } catch (err) {
      console.error("Public cloud fetch failed, using offline cache:", err);
    }
    return null;
  },

  async fetchPrivateCloudEntries(onEntryStream) {
    if (!db || !auth || !auth.currentUser) return null;
    try {
      const colRef = window.Firebase.collection(db, "natalie_journal_private_entries");
      const localEntries = this.getPrivateEntries();
      const publicEntries = this.getPublicEntries();
      
      const querySnapshot = await window.Firebase.getDocs(colRef);
      const cloudEntries = [];
      querySnapshot.forEach(doc => {
        const data = doc.data();
        if (data) {
          data.id = canonicalId(data.id || doc.id);
          cloudEntries.push(this.normalizeEntry(data));
        }
      });

      const mergedEntries = deduplicateEntries([...cloudEntries, ...localEntries, ...publicEntries]);
      this.savePrivateEntries(mergedEntries);
      if (onEntryStream) onEntryStream(mergedEntries);
      return mergedEntries;
    } catch (err) {
      console.error("Private cloud fetch failed, using offline cache:", err);
    }
    return null;
  },

  async fetchCloudSettings() {
    if (!db || !auth || !auth.currentUser) return null;
    try {
      const docRef = window.Firebase.doc(db, "natalie_journal_config", "settings");
      const docSnap = await window.Firebase.getDoc(docRef);
      if (docSnap.exists()) {
        const cloudSettings = docSnap.data();
        this.saveSettings(cloudSettings);
        return cloudSettings;
      }
    } catch (err) {
      console.error("Failed to fetch settings from Firestore:", err);
    }
    return null;
  },

  async saveCloudSettings(settings) {
    if (db && auth && auth.currentUser) {
      try {
        const docRef = window.Firebase.doc(db, "natalie_journal_config", "settings");
        await window.Firebase.setDoc(docRef, settings, { merge: true });
      } catch (err) {
        console.error("Failed to write settings to Firestore:", err);
      }
    }
  },

  async syncAllToCloud() {
    if (!db || !auth || !auth.currentUser) return;
    try {
      const privateEntries = this.getPrivateEntries();
      for (const entry of privateEntries) {
        await this.saveEntry(entry, entry.rawContent, entry.victorianContent, true);
      }
      console.log(`Successfully synced ${privateEntries.length} entries to public & private Firestore.`);
    } catch (err) {
      console.error("syncAllToCloud error:", err);
    }
  },

  // CBT Advices Persistence & Firestore Cloud Sync
  getCbtAdvices() {
    const raw = localStorage.getItem("ej_cbt_advices");
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  },

  async saveCbtAdvices(advices) {
    if (!Array.isArray(advices)) return;
    this.safeSetItem("ej_cbt_advices", JSON.stringify(advices));

    if (db && auth && auth.currentUser) {
      try {
        const docRef = window.Firebase.doc(db, "natalie_journal_config", "cbt_advices");
        await window.Firebase.setDoc(docRef, { advices, updatedAt: new Date().toISOString() }, { merge: true });
      } catch (err) {
        console.error("Failed to sync CBT advices to Firestore:", err);
      }
    }
  },

  async fetchCloudCbtAdvices() {
    if (!db || !auth || !auth.currentUser) return null;
    try {
      const docRef = window.Firebase.doc(db, "natalie_journal_config", "cbt_advices");
      const docSnap = await window.Firebase.getDoc(docRef);
      if (docSnap.exists()) {
        const data = docSnap.data();
        const cloudAdvices = data.advices || [];
        const localAdvices = this.getCbtAdvices();

        const adviceMap = new Map();
        localAdvices.forEach(a => { if (a && a.id) adviceMap.set(a.id, a); });
        cloudAdvices.forEach(a => { if (a && a.id) adviceMap.set(a.id, a); });

        const merged = Array.from(adviceMap.values());
        merged.sort((a, b) => safeParseDate(b.timestamp) - safeParseDate(a.timestamp));
        this.safeSetItem("ej_cbt_advices", JSON.stringify(merged));
        return merged;
      }
    } catch (err) {
      console.error("Failed to fetch CBT advices from Firestore:", err);
    }
    return null;
  },

  async deleteCbtAdvice(adviceId) {
    const advices = this.getCbtAdvices().filter(a => a.id !== adviceId);
    await this.saveCbtAdvices(advices);
    return advices;
  },

  async updateCbtAdvice(adviceId, newContent) {
    const advices = this.getCbtAdvices();
    const target = advices.find(a => a.id === adviceId);
    if (target) {
      target.content = newContent;
      target.updatedAt = new Date().toISOString();
      await this.saveCbtAdvices(advices);
    }
    return advices;
  }
};

// Formatting & Rendering
const Renderer = {
  escapeHtml(text) {
    if (!text) return "";
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  },
  render(text) {
    if (!text) return "";

    const lucideLockSvg = `<svg class="lucide-lock-icon" xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;

    // Extract image markdown tags OR raw data:image Base64 strings OR short img-xxx IDs
    const images = [];
    const publicRedactedBoxes = [];

    // Heal legacy corrupted text redactions before image parsing
    let cleanText = healRedactedImageTags(text);
    // Wrap bare un-enclosed █ characters back into ||██|| so they render as clean redacted blocks
    cleanText = wrapUnwrappedBlocks(cleanText);

    // Pass 1: Redacted Markdown image syntax ||![alt](url)||
    cleanText = cleanText.replace(/\|\|!\[([\s\S]*?)\]\(\s*(data:image\/[^\s)]+|img-[^\s)]+|https?:\/\/[^\s)]+)\s*\)\|\|/gi, (match, altText, dataUrl) => {
      if (!reminisceUnlocked) {
        publicRedactedBoxes.push(true);
        return `%%JOURNALPUBLICREDACTEDX${publicRedactedBoxes.length - 1}%%`;
      }
      const actualUrl = (dataUrl.startsWith("img-") && tempImageStore[dataUrl]) ? tempImageStore[dataUrl] : dataUrl;
      if (actualUrl && !actualUrl.startsWith("img-")) {
        let widthStyle = "";
        const wMatch = altText.match(/w=(\d+px|\d+%)/i) || altText.match(/(\d+px|\d+%);?/i);
        if (wMatch) {
          widthStyle = `width: ${wMatch[1]};`;
        }
        const rawTag = `![${altText}](${dataUrl})`;
        images.push({ dataUrl: actualUrl, widthStyle, isRedacted: true, rawTag });
        return `%%JOURNALIMGTOKENX${images.length - 1}%%`;
      }
      return "";
    });

    // Pass 2: Unredacted Markdown image syntax ![alt|w=320px](url) or ![alt](url)
    cleanText = cleanText.replace(/!\[([\s\S]*?)\]\(\s*(data:image\/[^\s)]+|img-[^\s)]+|https?:\/\/[^\s)]+)\s*\)/gi, (match, altText, dataUrl) => {
      const actualUrl = (dataUrl.startsWith("img-") && tempImageStore[dataUrl]) ? tempImageStore[dataUrl] : dataUrl;
      if (actualUrl && !actualUrl.startsWith("img-")) {
        let widthStyle = "";
        const wMatch = altText.match(/w=(\d+px|\d+%)/i) || altText.match(/(\d+px|\d+%);?/i);
        if (wMatch) {
          widthStyle = `width: ${wMatch[1]};`;
        }
        images.push({ dataUrl: actualUrl, widthStyle, isRedacted: false, rawTag: match });
        return `%%JOURNALIMGTOKENX${images.length - 1}%%`;
      }
      return "";
    });

    // Pass 3: Raw unparsed data:image Base64 URLs
    cleanText = cleanText.replace(/(data:image\/[a-zA-Z0-9\/+;=,-]+)/gi, (match, dataUrl) => {
      images.push({ dataUrl, widthStyle: "", isRedacted: false, rawTag: match });
      return `%%JOURNALIMGTOKENX${images.length - 1}%%`;
    });

    // Replace genuine ||[REDACTED_IMAGE]|| tags in public mode with placeholders
    cleanText = cleanText.replace(/\|\|\[REDACTED_IMAGE\]\|\|/gi, () => {
      publicRedactedBoxes.push(true);
      return `%%JOURNALPUBLICREDACTEDX${publicRedactedBoxes.length - 1}%%`;
    });

    // Clean up empty lines & excessive newlines surrounding image placeholders before \n -> <br>
    cleanText = cleanText.replace(/\n*%%JOURNALIMGTOKENX(\d+)%%\n*/g, '\n%%JOURNALIMGTOKENX$1%%\n');
    cleanText = cleanText.replace(/\n*%%JOURNALPUBLICREDACTEDX(\d+)%%\n*/g, '\n%%JOURNALPUBLICREDACTEDX$1%%\n');

    let escaped = this.escapeHtml(cleanText);

    // 1. Redacted secrets
    escaped = escaped.replace(/\|\|([\s\S]*?)\|\|/g, (match, secret) => {
      const attrSecret = secret.replace(/"/g, "&quot;").replace(/'/g, "&#039;");
      return `<span class="redacted-text" data-secret="${attrSecret}" title="Click to unredact secret">${secret}</span>`;
    });

    // 2. Bold + Italic: ***text***
    escaped = escaped.replace(/\*\*\*([^\s*][\s\S]*?[^\s*]|[^\s*])\*\*\*/g, '<strong><em>$1</em></strong>');

    // 3. Bold: **text** or __text__
    escaped = escaped.replace(/\*\*([^\s*][\s\S]*?[^\s*]|[^\s*])\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/(^|[^_])__([^\s_][\s\S]*?[^\s_]|[^\s_])__(?!_)/g, '$1<strong>$2</strong>');

    // 4. Italic: *text* or _text_
    escaped = escaped.replace(/(^|[^\*])\*([^\s*][\s\S]*?[^\s*]|[^\s*])\*(?!\*)/g, '$1<em>$2</em>');
    escaped = escaped.replace(/\b_([^\s_][\s\S]*?[^\s_]|[^\s_])_\b/g, '<em>$1</em>');

    // 5. Strikethrough: ~~text~~
    escaped = escaped.replace(/~~([^\s~][\s\S]*?[^\s~]|[^\s~])~~/g, '<del>$1</del>');

    // 6. Inline code: `code`
    escaped = escaped.replace(/`([^`\n]+)`/g, '<code class="journal-inline-code">$1</code>');

    // 7. Line breaks
    escaped = escaped.replace(/\n/g, '<br>');

    // Restore public redacted image boxes AFTER escapeHtml
    publicRedactedBoxes.forEach((_, idx) => {
      const publicBoxHtml = `<div class="public-redacted-box" title="Redacted Image Attachment">${lucideLockSvg}</div>`;
      escaped = escaped.replace(`%%JOURNALPUBLICREDACTEDX${idx}%%`, publicBoxHtml);
    });

    // Restore images wrapped in interactive resizable container (controls shown only when unlocked)
    images.forEach(({ dataUrl, widthStyle, isRedacted, rawTag }, idx) => {
      const styleAttr = widthStyle ? `style="${widthStyle}"` : '';
      const lucideUnlockSvg = `<svg class="lucide-unlock-icon" viewBox="0 0 24 24" style="width: 11px; height: 11px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; display: inline-block; vertical-align: -1px; margin-right: 3px;"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
      const lucideSmallLockSvg = `<svg class="lucide-lock-icon-sm" viewBox="0 0 24 24" style="width: 11px; height: 11px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; display: inline-block; vertical-align: -1px; margin-right: 3px;"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
      const redactBtnContent = isRedacted ? `${lucideUnlockSvg}UNREDACT` : `${lucideSmallLockSvg}REDACT`;
      const redactClass = isRedacted ? "redacted-img-container" : "";

      const controlsHtml = reminisceUnlocked ? `
        <div class="img-resize-bar" title="Image actions & size presets">
          <button type="button" class="btn-img-redact" data-img-idx="${idx}" data-raw-tag="${encodeURIComponent(rawTag)}" data-is-redacted="${isRedacted}">${redactBtnContent}</button>
          <button type="button" class="btn-img-size" data-size="280px">280px</button>
          <button type="button" class="btn-img-size" data-size="450px">450px</button>
          <button type="button" class="btn-img-size" data-size="100%">100%</button>
        </div>
      ` : '';

      const redactedOverlay = isRedacted ? `
        <div class="redacted-img-overlay" title="Redacted Image Attachment">
          ${lucideLockSvg}
        </div>
      ` : '';

      const resizeHandleHtml = reminisceUnlocked ? '<div class="img-resize-handle" title="Drag corner to resize image">⇲</div>' : '';

      const imgTag = `
        <div class="journal-img-container ${redactClass}" data-img-idx="${idx}">
          <div class="journal-img-frame">
            ${redactedOverlay}
            <img class="journal-entry-img" ${styleAttr} src="${dataUrl.trim()}" alt="Journal entry attachment" loading="lazy" />
            ${resizeHandleHtml}
          </div>
          ${controlsHtml}
        </div>
      `;
      escaped = escaped.replace(`%%JOURNALIMGTOKENX${idx}%%`, imgTag);
    });

    // Cleanly strip excessive <br> tags immediately preceding or following block image containers & public redacted boxes
    escaped = escaped.replace(/(<br\s*\/?>\s*)+<div class="journal-img-container"/g, '<div class="journal-img-container"');
    escaped = escaped.replace(/<\/div>\s*(<br\s*\/?>\s*)+/g, '</div>');
    escaped = escaped.replace(/(<br\s*\/?>\s*)+<div class="public-redacted-box"/g, '<div class="public-redacted-box"');
    escaped = escaped.replace(/<\/div>\s*(<br\s*\/?>\s*)+/g, '</div>');

    return escaped;
  },
  getDateParts(dateString) {
    const date = new Date(dateString);
    const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    const month = months[date.getMonth()];
    const day = String(date.getDate()).padStart(2, '0');
    const year = date.getFullYear();
    return { monthDay: `${month} ${day}`, year: year };
  },
  formatTime(dateString) {
    const date = new Date(dateString);
    let hours = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12; 
    return `${padZero(hours)}:${minutes} ${ampm}`;
  },
  formatFullDateTime(dateString) {
    const date = new Date(dateString);
    const d = padZero(date.getDate());
    const m = padZero(date.getMonth() + 1);
    const y = date.getFullYear();
    const time = this.formatTime(date);
    return `${m}.${d}.${y}, ${time}`;
  }
};

function padZero(num) {
  return String(num).padStart(2, '0');
}

function initTextareaAutoResize(textarea) {
  const adjustHeight = () => {
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
  };
  textarea.addEventListener("input", adjustHeight);
  setTimeout(adjustHeight, 0);
}

// Image Upload & Compression Helper
function compressImage(file, maxDimension = 800, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let width = img.width;
        let height = img.height;

        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve(dataUrl);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

const tempImageStore = {};

function insertImageTagAtCursor(textarea, dataUrl) {
  const imgId = "img-" + Date.now() + "-" + Math.random().toString(36).substring(2, 7);
  tempImageStore[imgId] = dataUrl;

  const start = textarea.selectionStart || 0;
  const end = textarea.selectionEnd || 0;
  const text = textarea.value;
  const shortTag = `\n![attached-image](${imgId})\n`;

  textarea.value = text.substring(0, start) + shortTag + text.substring(end);
  textarea.selectionStart = textarea.selectionEnd = start + shortTag.length;
  textarea.focus();
  
  textarea.style.height = "auto";
  textarea.style.height = textarea.scrollHeight + "px";
}

// AI Engine
const AIEngine = {
  async rewrite(rawContent, onProgress = null) {
    const settings = DB.getSettings();
    if (!settings.apiKey) {
      throw new Error("API Key Missing: Please configure your Gemini API Key in MENU.");
    }

    // Protect image attachments by replacing Base64 tags or short img-xxx IDs with tokens before API call
    const imageTokens = [];
    const sanitizedText = rawContent.replace(/!\[.*?\]\((data:image\/[^)]+|img-[^)]+)\)/g, (match, urlOrId) => {
      const token = `[[JOURNAL_IMG_${imageTokens.length}]]`;
      const fullUrl = (urlOrId.startsWith("img-") && tempImageStore[urlOrId]) ? tempImageStore[urlOrId] : urlOrId;
      const fullMatch = `![attached-image](${fullUrl})`;
      imageTokens.push({ token, fullMatch });
      return `\n${token}\n`;
    });

    const model = settings.model || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${settings.apiKey}`;

    const MANDATORY_SYSTEM_HEADER = `CRITICAL DIRECTIVE: You are a silent, non-conversational text editor and transcriber ONLY. Output ONLY the processed journal entry text itself. NEVER speak directly to the user. NEVER express sympathy, offer unsolicited advice, suggest therapy, or add conversational preambles/postscripts (such as "I'm sorry you are feeling", "As an AI", "I hope things get better", "consider reaching out to a professional"). NEVER use the first person ("I", "my", "we"). Respond WITH THE REWRITTEN JOURNAL TEXT ONLY.\n\n`;
    const finalInstruction = MANDATORY_SYSTEM_HEADER + (settings.systemInstruction || DEFAULT_SYSTEM_INSTRUCTION);

    const requestPayload = {
      contents: [
        {
          parts: [
            { text: sanitizedText }
          ]
        }
      ],
      systemInstruction: {
        parts: [
          { text: finalInstruction }
        ]
      },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
      ]
    };

    const maxTries = 3;
    const retryDelaySec = Math.max(5, parseInt(settings.annotationRetryDelay || 20, 10));

    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(requestPayload)
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          const errMsg = errData.error?.message || response.statusText || `HTTP ${response.status}`;
          console.error(`AIEngine Error (${model}) [Attempt ${attempt}/${maxTries}]:`, errMsg);

          const isRateLimitOrDemand = response.status === 429 || response.status === 503 || /rate limit|quota|exhausted|high demand|overloaded|capacity|resource/i.test(errMsg);

          if (isRateLimitOrDemand && attempt < maxTries) {
            console.warn(`Rate limit / High demand hit on attempt ${attempt}. Waiting ${retryDelaySec}s before retry...`);
            for (let s = retryDelaySec; s > 0; s--) {
              if (onProgress) onProgress(`✦ High demand. Retrying in ${s}s (Attempt ${attempt}/${maxTries - 1})...`);
              await new Promise(r => setTimeout(r, 1000));
            }
            if (onProgress) onProgress("Transcribing entry...");
            continue;
          }

          throw new Error(errMsg);
        }

        const responseData = await response.json();
        const candidate = responseData.candidates?.[0];
        let rawTextResponse = candidate?.content?.parts?.[0]?.text;
        
        if (!rawTextResponse) {
          throw new Error(candidate?.finishReason ? `Model filtered response (${candidate.finishReason})` : "Model returned empty response.");
        }

        let rewritten = rawTextResponse.trim();

        // Therapy & Conversational Preach Filter: Detect if AI broke character into unsolicited therapy advice
        const conversationalKeywords = [
          "therapist",
          "mental health professional",
          "seek professional help",
          "counselor",
          "crisis helpline",
          "988 hotline",
          "I'm so sorry you",
          "I am so sorry you",
          "I am sorry to hear that you",
          "As an AI language model",
          "As an AI,",
          "As an AI ",
          "feel free to reach out to a professional",
          "please know that you are not alone",
          "remember to take care of yourself",
          "if you or someone you know is struggling",
          "please seek support",
          "national suicide prevention",
          "reach out to a healthcare professional"
        ];
        
        const isConversational = conversationalKeywords.some(keyword => {
          const regex = new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, "i");
          return regex.test(rewritten) && !regex.test(rawContent);
        });

        if (isConversational) {
          console.warn("Blocked sympathizing/conversational AI response:", rewritten);
          rewritten = rawContent;
          if (typeof UI !== "undefined" && UI.showNotification) {
            UI.showNotification("Preserved raw reflection without AI commentary.");
          }
        }

        // Substitute image tokens back to their original position in the Victorian response
        imageTokens.forEach(({ token, fullMatch }) => {
          if (rewritten.includes(token)) {
            rewritten = rewritten.replace(token, fullMatch);
          } else {
            rewritten += `\n\n${fullMatch}`;
          }
        });

        return rewritten;
      } catch (err) {
        if (attempt < maxTries && (/rate limit|quota|exhausted|high demand|overloaded|capacity|network|fetch|failed to fetch/i.test(err.message))) {
          for (let s = retryDelaySec; s > 0; s--) {
            if (onProgress) onProgress(`✦ Connection glitch. Retrying in ${s}s (Attempt ${attempt}/${maxTries - 1})...`);
            await new Promise(r => setTimeout(r, 1000));
          }
          if (onProgress) onProgress("Transcribing entry...");
          continue;
        }
        throw err;
      }
    }
  }
};

// Premium temporary snackbar & modal alert helper (Global Scope)
const UI = {
  _snackbarTimeout: null,
  showNotification(message, duration = 3000) {
    const snackbar = document.getElementById("snackbar");
    if (!snackbar) return;
    
    snackbar.textContent = message;
    snackbar.classList.add("show");
    
    if (this._snackbarTimeout) {
      clearTimeout(this._snackbarTimeout);
    }
    
    this._snackbarTimeout = setTimeout(() => {
      snackbar.classList.remove("show");
    }, duration);
  },
  
  showAlert(message, title = "GENERATION NOTICE") {
    return new Promise((resolve) => {
      const modal = document.getElementById("modal-confirm");
      const msgEl = document.getElementById("confirm-message");
      const titleEl = document.getElementById("confirm-title");
      const cancelBtn = document.getElementById("btn-confirm-cancel");
      const actionBtn = document.getElementById("btn-confirm-action");
      const closeBtn = document.getElementById("btn-close-confirm");
      if (!modal) {
        alert(message);
        resolve();
        return;
      }
      
      titleEl.textContent = title;
      msgEl.textContent = message;
      if (cancelBtn) cancelBtn.style.display = "none";
      if (actionBtn) actionBtn.textContent = "DISMISS";
      modal.style.display = "flex";
      
      const cleanup = () => {
        modal.style.display = "none";
        if (cancelBtn) cancelBtn.style.display = "inline-block";
        if (actionBtn) actionBtn.textContent = "CONFIRM";
        actionBtn.removeEventListener("click", onDismiss);
        closeBtn.removeEventListener("click", onDismiss);
        resolve();
      };
      
      function onDismiss() { cleanup(); }
      
      closeBtn.addEventListener("click", onDismiss);
      actionBtn.addEventListener("click", onDismiss);
    });
  },

  showConfirm(message, title = "CONFIRMATION") {
    return new Promise((resolve) => {
      const modal = document.getElementById("modal-confirm");
      const msgEl = document.getElementById("confirm-message");
      const titleEl = document.getElementById("confirm-title");
      const cancelBtn = document.getElementById("btn-confirm-cancel");
      const actionBtn = document.getElementById("btn-confirm-action");
      const closeBtn = document.getElementById("btn-close-confirm");
      
      titleEl.textContent = title;
      msgEl.textContent = message;
      if (cancelBtn) cancelBtn.style.display = "inline-block";
      if (actionBtn) actionBtn.textContent = "CONFIRM";
      modal.style.display = "flex";
      
      const cleanup = (value) => {
        modal.style.display = "none";
        cancelBtn.removeEventListener("click", onCancel);
        actionBtn.removeEventListener("click", onConfirm);
        closeBtn.removeEventListener("click", onCancel);
        resolve(value);
      };
      
      function onCancel() { cleanup(false); }
      function onConfirm() { cleanup(true); }
      
      cancelBtn.addEventListener("click", onCancel);
      closeBtn.addEventListener("click", onCancel);
      actionBtn.addEventListener("click", onConfirm);
    });
  }
};
window.UI = UI;

// AI Observer Case Notes Engine (Reminisce Mode Only)
const PsychEngine = {
  activeJobs: new Set(),
  isSyncing: false,

  async generateNote(targetEntry, allEntries, isRetrospective = false) {
    const settings = DB.getSettings();
    if (!settings.apiKey) {
      if (typeof UI !== "undefined" && UI.showAlert) {
        UI.showAlert("Please configure your Gemini API Key in MENU to generate notes.", "API KEY REQUIRED");
      }
      return null;
    }

    // STRICT: Use ONLY the chosen model with ZERO fallbacks
    const currentModel = settings.psychModel || "gemini-3.1-pro-preview";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${settings.apiKey}`;

    const PSYCH_SYSTEM_PROMPT = `You are an astute, objective clinical psychologist and behavioral analyst providing perceptive case notes on the longitudinal journal reflections of Natalie.
You are studying Natalie's behavioral patterns, emotional dynamics, defense mechanisms, relational boundaries, and psychological shifts across time in an authentic longitudinal study.

CORE ANALYTICAL DIRECTIVES:
1. ELIMINATE REPETITIVE OPENING FORMULAS (CRITICAL):
   - STRICTLY AVOID robotic "[Subject] [Verb]" opening formulas. NEVER start notes with boilerplate phrasing such as:
     • "Natalie experiences..."
     • "Natalie demonstrates..."
     • "Natalie's reflection reveals/documents/highlights..."
     • "Natalie navigates/struggles with..."
     • "In this reflection, Natalie..."
   - DIVERSIFY YOUR ANALYTICAL ENTRANCE ANGLES: Lead directly with the psychological phenomenon, defense mechanism, emotional tension, or behavioral pattern itself. For example:
     • Dynamic Tension: "The friction between relational desire and fear of being a burden surfaces prominently here..."
     • Defense Mechanisms: "Displacing anxiety into solitary physical comfort acts as an effective self-soothing buffer..."
     • Longitudinal Evolution: "A noticeable shift from earlier entries emerges in how social boundaries are negotiated..."
     • Subtextual Inquiries: "Beneath the casual surface lies a distinct ambivalence regarding..."
     • Somatic & Comfort Dynamics: "Sensory rituals function here as an active regulatory mechanism against overstimulation..."
   - Use Natalie's name naturally throughout the observation rather than as an unthinking first-word opener.

2. THE GOLDEN MIDDLE GROUND (THOUGHTFUL, PROPORTIONATE & SUBSTANTIVE):
   - Aim for 1 cohesive, well-crafted clinical observation (typically 1 substantive paragraph of 3 to 5 sentences, approx. 60–120 words).
   - Avoid two extremes:
     • DO NOT write curt, sterile 1-sentence dismissals.
     • DO NOT write bloated, multi-page dissertations padded with academic jargon.
   - For casual / everyday reflections: Unpack the genuine psychological subtext (coping rituals, solitary decompression, autonomy, sensory grounding) with nuance in a solid paragraph.
   - For emotionally heavy reflections: Provide deep, penetrating insight into defense mechanisms, relational conflicts, and somatic expressions (1–2 focused paragraphs).

3. NEVER OPEN WITH OR RESTATE TIMESTAMPS OR DATES: Absolutely DO NOT begin notes by referencing the hour, time of day, clock time, or calendar date (e.g. NEVER start with "At 9:11 AM...", "In this early morning reflection...", "Written on August 23rd...", "In this entry from 04:35 AM...", "Late at night..."). Dive straight into the psychological dynamics immediately.

4. OBJECTIVE & UNBIASED: Observe her psychological realities candidly—defenses, avoidance strategies, cognitive distortions, ambivalence, social anxieties, somatic expressions, genuine joys, or self-criticisms—with unvarnished intellectual curiosity and clinical detachment.

5. STRICTLY NO SYCOPHANCY, CHEERLEADING, OR FORCED AFFIRMATION: Do not flatter, validate, comfort, or attempt to "empower" her. Avoid therapeutic patronizing or praise. Provide cold, sharp, honest, neutral psychological observation.

6. NO DIRECT ADVICE OR THERAPY: Do not tell her what to do, how to fix things, or suggest coping exercises. Analyze what is actually happening beneath the surface.

7. LONGITUDINAL CONTINUITY: Connect your observations to patterns noted in prior entries and prior case notes when relevant, watching how her psychological landscape shifts over weeks and months.

8. IGNORE STYLISTIC FLOURISHES: Strictly avoid commenting on prose style or Victorian phrasing. Focus 100% on her authentic thoughts, emotions, actions, and real human experiences.

9. COMPLETE SENTENCES & THOUGHT INTEGRITY: Always complete every sentence and observation fully with clean terminal punctuation.`;

    // Compile chronological timeline summary with prior reflections AND prior case notes as longitudinal context
    const sortedEntries = [...allEntries].sort((a, b) => new Date(a.date || a.createdAt || 0) - new Date(b.date || b.createdAt || 0));
    const targetTime = new Date(targetEntry.date || targetEntry.createdAt || 0).getTime();

    // Include prior entries in chronological sequence
    const priorEntries = sortedEntries.filter(e => {
      const eTime = new Date(e.date || e.createdAt || 0).getTime();
      return canonicalId(e.id) !== canonicalId(targetEntry.id) && eTime <= targetTime;
    });

    const timelineContext = priorEntries.map((e, idx) => {
      const d = Renderer.formatFullDateTime(e.date || e.createdAt);
      const textSample = (e.rawContent || e.victorianContent || e.publicContent || "").replace(/!\[.*?\]\(.*?\)/g, "[Image]").substring(0, 400);
      
      let notesSection = "";
      if (e.psychAnnotations && e.psychAnnotations.length > 0) {
        const notesStr = e.psychAnnotations.map(n => `  - Case Note: "${n.note}"`).join("\n");
        notesSection = `\nPrior Analyst Notes:\n${notesStr}`;
      }
      
      return `[Entry ${idx + 1} - ${d}]:\nReflection: "${textSample}"${notesSection}`;
    }).join("\n\n---\n\n");

    const targetContent = targetEntry.rawContent || targetEntry.victorianContent || "";

    const userPrompt = `LONGITUDINAL JOURNAL CONTEXT OF NATALIE (Chronological order of prior reflections and past clinical case notes):\n${timelineContext ? timelineContext : "(This is Natalie's earliest recorded entry in the study.)"}\n\nTARGET ENTRY CURRENTLY BEING ANALYZED:\nReflection: "${targetContent}"\n\nProvide your clinical case note on this target entry. Aim for the golden middle ground: a thoughtful, substantive 1-paragraph clinical observation (~3–5 sentences) unpacking her authentic psychological subtext and patterns. Lead directly with the psychological dynamic or behavioral pattern itself rather than formulaic "Natalie experiences..." opening templates. Dive straight into your observation without mentioning timestamps or introductory formulas.`;

    const payload = {
      contents: [{ parts: [{ text: userPrompt }] }],
      systemInstruction: { parts: [{ text: PSYCH_SYSTEM_PROMPT }] },
      generationConfig: {
        maxOutputTokens: 2048
      },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
      ]
    };

    const maxTries = 3; // 1 initial attempt + 2 retries
    const retryDelaySec = Math.max(5, parseInt(settings.annotationRetryDelay || 20, 10));

    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          const errMsg = errData.error?.message || response.statusText || `HTTP ${response.status}`;
          console.error(`PsychEngine API Error (${currentModel}) [Attempt ${attempt}/${maxTries}]:`, errMsg);

          const isRateLimitOrDemand = response.status === 429 || response.status === 503 || /rate limit|quota|exhausted|high demand|overloaded|capacity|resource/i.test(errMsg);

          if (isRateLimitOrDemand && attempt < maxTries) {
            console.warn(`Rate limit / High demand hit on attempt ${attempt}. Waiting ${retryDelaySec}s before attempt ${attempt + 1}...`);
            
            // Interactive 1-second countdown ticker inside the card pulse
            for (let s = retryDelaySec; s > 0; s--) {
              this.updateCardLoading(targetEntry.id, true, `High demand. Retrying in ${s}s (Attempt ${attempt}/${maxTries - 1})...`);
              await new Promise(r => setTimeout(r, 1000));
            }
            this.updateCardLoading(targetEntry.id, true, `Annotating reflection...`);
            continue;
          }

          if (typeof UI !== "undefined" && UI.showAlert) {
            UI.showAlert(`Could not generate notes with model "${currentModel}".\n\nReason: ${errMsg}\n\nPlease check your model selection or API key in MENU.`, "GENERATION FAILED");
          }
          return null;
        }

        const data = await response.json();
        const candidate = data.candidates?.[0];
        let text = candidate?.content?.parts?.[0]?.text;
        if (!text) {
          if (typeof UI !== "undefined" && UI.showAlert) {
            UI.showAlert(`Model "${currentModel}" returned an empty response or was filtered by safety settings.`, "GENERATION NOTICE");
          }
          return null;
        }
        text = text.trim();

        // Ensure sentence completeness and clean termination
        if (candidate?.finishReason === "MAX_TOKENS" || (text && !/[.!?…"”']$/.test(text))) {
          const lastTerminal = Math.max(text.lastIndexOf('.'), text.lastIndexOf('!'), text.lastIndexOf('?'), text.lastIndexOf('”'), text.lastIndexOf('"'));
          if (lastTerminal > 25) {
            text = text.slice(0, lastTerminal + 1).trim();
          }
        }
        return text;
      } catch (e) {
        console.error(`PsychEngine network error with ${currentModel} [Attempt ${attempt}/${maxTries}]:`, e);
        if (attempt < maxTries) {
          for (let s = retryDelaySec; s > 0; s--) {
            this.updateCardLoading(targetEntry.id, true, `Connection glitch. Retrying in ${s}s (Attempt ${attempt}/${maxTries - 1})...`);
            await new Promise(r => setTimeout(r, 1000));
          }
          this.updateCardLoading(targetEntry.id, true, `Annotating reflection...`);
          continue;
        }
        if (typeof UI !== "undefined" && UI.showAlert) {
          UI.showAlert(`Network failure connecting to Gemini model "${currentModel}".\n\n${e.message}`, "CONNECTION ERROR");
        }
        return null;
      }
    }
  },

  async annotateNext() {
    const settings = DB.getSettings();
    if (!settings.apiKey) {
      if (typeof UI !== "undefined" && UI.showAlert) {
        UI.showAlert("Please configure your Gemini API Key in MENU to generate notes.", "API KEY REQUIRED");
      }
      return;
    }

    const privateEntries = DB.getPrivateEntries();
    const missing = privateEntries.filter(e => !e.psychAnnotations || e.psychAnnotations.length === 0);

    if (missing.length === 0) {
      UI.showNotification("All reflections already have annotations.");
      return;
    }

    // Sort oldest first
    missing.sort((a, b) => new Date(a.date || a.createdAt || 0) - new Date(b.date || b.createdAt || 0));
    const oldestMissing = missing[0];

    UI.showNotification("Annotating next reflection...");
    
    // Automatically show annotations column if currently hidden
    if (!document.body.classList.contains("show-annotations")) {
      document.body.classList.add("show-annotations");
      const btnToggle = document.getElementById("btn-toggle-annotations");
      if (btnToggle) btnToggle.classList.add("active");
      localStorage.setItem("ej_show_annotations", "true");
    }

    await this.generateForEntry(oldestMissing);
    UI.showNotification("Annotation complete!");
  },

  // Persistent Batch Queue Management
  getQueueState() {
    const raw = localStorage.getItem("ej_batch_annotate_queue");
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch(e) {
      return null;
    }
  },

  saveQueueState(state) {
    if (!state) {
      localStorage.removeItem("ej_batch_annotate_queue");
    } else {
      localStorage.setItem("ej_batch_annotate_queue", JSON.stringify(state));
    }
  },

  updateBatchUI(current, total, statusText = null) {
    const widget = document.getElementById("batch-annotate-progress");
    const statsEl = document.getElementById("batch-progress-stats");
    const fillEl = document.getElementById("batch-progress-fill");
    const statusEl = document.getElementById("batch-progress-status");
    const pauseBtn = document.getElementById("btn-batch-pause");

    if (!widget) return;
    if (total === 0 || (!this.isSyncing && (!this.getQueueState() || !this.getQueueState().isRunning))) {
      widget.style.display = "none";
      return;
    }

    widget.style.display = "block";
    if (statsEl) statsEl.textContent = `${current} / ${total}`;
    if (fillEl) fillEl.style.width = `${Math.round((current / total) * 100)}%`;
    if (statusEl && statusText) statusEl.textContent = statusText;
    if (pauseBtn) pauseBtn.textContent = this.isSyncing ? "PAUSE" : "RESUME";
  },

  async autoSync(targetList = null) {
    const settings = DB.getSettings();
    if (!settings.apiKey) {
      if (typeof UI !== "undefined" && UI.showAlert) {
        UI.showAlert("Please configure your Gemini API Key in MENU to generate notes.", "API KEY REQUIRED");
      }
      return;
    }

    const privateEntries = DB.getPrivateEntries();
    const missing = (targetList || privateEntries.filter(e => !e.psychAnnotations || e.psychAnnotations.length === 0));

    if (missing.length === 0) {
      UI.showNotification("All reflections are already annotated.");
      this.saveQueueState(null);
      this.updateBatchUI(0, 0);
      return;
    }

    // Sort oldest first
    missing.sort((a, b) => new Date(a.date || a.createdAt || 0) - new Date(b.date || b.createdAt || 0));

    const queueState = {
      isRunning: true,
      pendingIds: missing.map(e => e.id),
      completedIds: [],
      totalCount: missing.length,
      startedAt: new Date().toISOString()
    };

    this.saveQueueState(queueState);
    await this.processQueue();
  },

  async resumeQueue() {
    const queueState = this.getQueueState();
    if (!queueState || !queueState.isRunning || !Array.isArray(queueState.pendingIds) || queueState.pendingIds.length === 0) {
      return;
    }
    console.log(`[PsychEngine] Resuming unfinished batch annotation queue (${queueState.completedIds.length}/${queueState.totalCount} completed)...`);
    UI.showNotification(`✦ Resuming batch annotation (${queueState.completedIds.length} of ${queueState.totalCount} completed)...`);
    await this.processQueue();
  },

  pauseQueue() {
    const queueState = this.getQueueState();
    if (queueState) {
      queueState.isRunning = false;
      this.saveQueueState(queueState);
    }
    this.isSyncing = false;
    this.updateBatchUI(
      queueState ? queueState.completedIds.length : 0,
      queueState ? queueState.totalCount : 0,
      "Batch paused."
    );
    UI.showNotification("Batch annotation paused.");
  },

  async processQueue() {
    if (this.isSyncing) return;
    this.isSyncing = true;

    const beforeUnloadHandler = (e) => {
      if (this.isSyncing) {
        e.preventDefault();
        e.returnValue = "Batch annotation is in progress. Progress is automatically saved.";
        return e.returnValue;
      }
    };
    window.addEventListener("beforeunload", beforeUnloadHandler);

    try {
      while (this.isSyncing) {
        const queueState = this.getQueueState();
        if (!queueState || !queueState.isRunning || queueState.pendingIds.length === 0) {
          break;
        }

        const nextId = queueState.pendingIds[0];
        const privateEntries = DB.getPrivateEntries();
        const entry = privateEntries.find(e => canonicalId(e.id) === canonicalId(nextId));

        if (!entry) {
          queueState.pendingIds.shift();
          this.saveQueueState(queueState);
          continue;
        }

        const currentStep = queueState.completedIds.length + 1;
        const total = queueState.totalCount;
        this.updateBatchUI(currentStep - 1, total, `Annotating reflection ${currentStep} of ${total}...`);

        await this.generateForEntry(entry);

        queueState.pendingIds.shift();
        queueState.completedIds.push(entry.id);
        queueState.updatedAt = new Date().toISOString();
        this.saveQueueState(queueState);

        this.updateBatchUI(queueState.completedIds.length, total, `Completed ${queueState.completedIds.length} of ${total}`);
      }

      const finalState = this.getQueueState();
      if (finalState && finalState.pendingIds.length === 0) {
        this.saveQueueState(null);
        this.updateBatchUI(0, 0);
        UI.showNotification("✦ All reflections successfully annotated!");
      }
    } finally {
      this.isSyncing = false;
      window.removeEventListener("beforeunload", beforeUnloadHandler);
    }
  },

  async generateForEntry(entry) {
    if (!entry || !reminisceUnlocked) return;
    const settings = DB.getSettings();
    if (!settings.apiKey) return;

    this.activeJobs.add(entry.id);
    this.updateCardLoading(entry.id, true);

    const privateEntries = DB.getPrivateEntries();
    const noteText = await this.generateNote(entry, privateEntries);
    this.activeJobs.delete(entry.id);

    if (noteText) {
      const newNote = {
        id: "obs-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
        timestamp: new Date().toISOString(),
        tag: "ANNOTATION",
        note: noteText
      };

      const currentPrivate = DB.getPrivateEntries();
      const target = currentPrivate.find(e => e.id === entry.id) || entry;
      if (!target.psychAnnotations) target.psychAnnotations = [];
      target.psychAnnotations.push(newNote);
      await DB.saveEntry(target);
      this.updateCardDOM(target);
    } else {
      this.updateCardLoading(entry.id, false);
    }
  },

  updateCardLoading(entryId, isLoading, customMessage = null) {
    const row = document.querySelector(`.timeline-row[data-id="${entryId}"]`);
    if (!row) return;
    const panel = row.querySelector(".entry-annotation-panel");
    if (!panel) return;
    let pulse = panel.querySelector(".psych-loading-pulse");
    const msg = customMessage || "Annotating reflection...";
    if (isLoading) {
      if (!pulse) {
        pulse = document.createElement("div");
        pulse.className = "psych-loading-pulse";
        pulse.innerHTML = `<span class="pulse-star">✦</span><span class="pulse-msg">${msg}</span>`;
        panel.appendChild(pulse);
      } else {
        const msgSpan = pulse.querySelector(".pulse-msg") || pulse.querySelector("span:not(.pulse-star)");
        if (msgSpan) msgSpan.textContent = msg;
      }
    } else {
      if (pulse) pulse.remove();
    }
  },

  updateCardDOM(entry) {
    const row = document.querySelector(`.timeline-row[data-id="${entry.id}"]`);
    if (!row) return;
    const panel = row.querySelector(".entry-annotation-panel");
    if (!panel) return;
    
    panel.innerHTML = PsychEngine.renderPanelContent(entry);
  },

  renderPanelContent(entry) {
    const notes = entry.psychAnnotations || [];
    const targetId = canonicalId(entry.id);
    const isLoading = this.activeJobs.has(targetId);

    let notesHtml = "";
    if (notes.length > 0) {
      notesHtml = notes.map(n => {
        const timeStr = Renderer.formatTime(n.timestamp || entry.createdAt);
        return `
          <div class="psych-note-item" data-note-id="${n.id}">
            <div class="psych-note-top">
              <span class="psych-note-tag">✦ ${n.tag || 'ANNOTATION'} · ${timeStr}</span>
              <div class="psych-note-actions">
                <button type="button" class="btn-edit-note" data-entry-id="${targetId}" data-note-id="${n.id}" title="Edit Note">
                  <svg class="lucide-edit-icon" viewBox="0 0 24 24" style="width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                </button>
                <button type="button" class="btn-delete-note" data-entry-id="${targetId}" data-note-id="${n.id}" title="Discard Note">✕</button>
              </div>
            </div>
            <div class="psych-note-body">${Renderer.render(n.note)}</div>
          </div>
        `;
      }).join("");
    }

    const pulseHtml = isLoading ? `
      <div class="psych-loading-pulse">
        <span class="pulse-star">✦</span>
        <span>Annotating reflection...</span>
      </div>
    ` : "";

    if (notes.length === 0 && !isLoading) {
      notesHtml = `<div class="psych-note-body" style="color: var(--ink-muted); font-style: italic; font-size: 11px;">Pending annotation...</div>`;
    }

    return `
      <div class="psych-panel-header">
        <span class="psych-panel-title"><svg class="lucide-brain-icon" viewBox="0 0 24 24" style="width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04Z"/></svg> NOTES</span>
      </div>
      <div class="psych-notes-list">
        ${notesHtml}
        ${pulseHtml}
      </div>
    `;
  }
};

// Cognitive Behavioral Therapy (CBT) Quality-of-Life Advices Engine
const CBTEngine = {
  isGenerating: false,

  async generateAdvice() {
    const settings = DB.getSettings();
    if (!settings.apiKey) {
      if (typeof UI !== "undefined" && UI.showAlert) {
        UI.showAlert("Please configure your Gemini API Key in MENU to generate CBT advice.", "API KEY REQUIRED");
      }
      return null;
    }

    const currentModel = settings.psychModel || "gemini-3.1-pro-preview";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${settings.apiKey}`;

    const CBT_SYSTEM_PROMPT = `You are a world-class clinical therapist and cognitive behavioral therapy (CBT) specialist conducting an ongoing longitudinal quality-of-life consultation for Natalie.
Your role is to formulate actionable, gentle, highly practical CBT practices and micro-routine adjustments tailored directly to Natalie's authentic lived experiences, defense mechanisms, emotional struggles, relational patterns, and somatic symptoms.

CRITICAL THERAPEUTIC PRINCIPLES & INTERVENTION RULES:
1. FOCUS ON LOW-FRICTION MICRO-HABITS (ZERO OVERWHELM):
   - Natalie explicitly prefers small, effortless practices that she can seamlessly slip into her daily routine without huge commitments, major willpower drains, or rigid lifestyle overhauls.
   - Interventions must be concrete, 1-to-2-minute micro-actions (e.g. 30-second somatic resets, cognitive reframing cues stacked onto existing daily habits like making tea or standing in the shower, gentle behavioral curiosity experiments).
2. DEEP CONTEXTUAL GROUNDING:
   - Base your recommendations on her real journal reflections AND the analyst's longitudinal case notes.
   - Address her specific psychological themes (e.g., social anxiety / fear of burdening friends, somatic displacement like migraines/tummyaches, dysphoria/misgendering emotional recovery, perfectionism/isolation tendencies, guilt around rest, health anxiety).
3. EMPATHETIC, NON-PATRONIZING CLINICAL TONE:
   - Grounded, warm, perceptive, and intellectually honest.
   - Avoid generic platitudes ("Take a deep breath!", "Practice self-care!"). Provide precise, tailored cognitive behavioral mechanisms.
4. STRUCTURE OF EACH ADVICE CONSULTATION:
   Format clearly with clean markdown headings and bullet points:
   ### ✦ Core Cognitive Insight
   (1–2 sentences pinpointing the specific cognitive distortion, automatic thought loop, or behavioral avoidance pattern highlighted in recent reflections.)
   ### ✦ Routine Micro-Practices (1–2 Min Habits)
   (2–3 concrete, ultra-low-friction micro-actions designed to slip effortlessly into existing daily moments.)
   ### ✦ Low-Stakes Behavioral Experiment
   (A gentle, curiosity-driven experiment to test an alternative thought or action this week without pressure.)`;

    // 1. Gather all private reflections in chronological order
    const privateEntries = DB.getPrivateEntries();
    const sortedEntries = [...privateEntries].sort((a, b) => new Date(a.date || a.createdAt || 0) - new Date(b.date || b.createdAt || 0));

    const fullTimelineContext = sortedEntries.map((e, idx) => {
      const d = Renderer.formatFullDateTime(e.date || e.createdAt);
      const text = (e.rawContent || e.victorianContent || "").replace(/!\[.*?\]\(.*?\)/g, "[Image]");
      let notesStr = "";
      if (e.psychAnnotations && e.psychAnnotations.length > 0) {
        notesStr = "\n  Case Notes: " + e.psychAnnotations.map(n => `"${n.note}"`).join(" | ");
      }
      return `[Entry ${idx + 1} - ${d}]:\n"${text}"${notesStr}`;
    }).join("\n\n---\n\n");

    // 2. Gather prior CBT advice history
    const priorAdvices = DB.getCbtAdvices();
    let priorAdvicesContext = "";
    if (priorAdvices.length > 0) {
      priorAdvicesContext = "\n\nPRIOR CBT ADVICE SESSIONS (Build upon these and evolve recommendations with new information):\n" +
        priorAdvices.slice(0, 5).map((a, i) => `[Session ${i + 1} (${Renderer.formatFullDateTime(a.timestamp)})]:\n${a.content}`).join("\n\n---\n\n");
    }

    const userPrompt = `COMPLETE LONGITUDINAL JOURNAL & CASE NOTES OF NATALIE:\n${fullTimelineContext}${priorAdvicesContext}\n\nBased on Natalie's entire reflection history and psychologist observations, formulate your new CBT quality-of-life consultation. Focus on actionable micro-habits she can slip effortlessly into her daily routine. Output your structured consultation advice directly.`;

    const payload = {
      contents: [{ parts: [{ text: userPrompt }] }],
      systemInstruction: { parts: [{ text: CBT_SYSTEM_PROMPT }] },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
      ]
    };

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error?.message || `API error ${res.status}`);
    }

    const candidate = data.candidates?.[0];
    const adviceText = candidate?.content?.parts?.[0]?.text?.trim();
    if (!adviceText) {
      throw new Error("No advice content generated from API.");
    }

    const newAdviceObj = {
      id: "cbt-" + Date.now() + "-" + Math.random().toString(36).substring(2, 6),
      timestamp: new Date().toISOString(),
      model: currentModel,
      content: adviceText
    };

    const existingAdvices = DB.getCbtAdvices();
    existingAdvices.unshift(newAdviceObj);
    await DB.saveCbtAdvices(existingAdvices);
    return newAdviceObj;
  },

  renderAdvicesList() {
    const listContainer = document.getElementById("cbt-advices-list");
    const emptyState = document.getElementById("cbt-empty-state");
    const countBadge = document.getElementById("cbt-advices-count");
    if (!listContainer) return;

    const advices = DB.getCbtAdvices();
    if (countBadge) {
      countBadge.textContent = `${advices.length} SESSION${advices.length === 1 ? '' : 'S'} RECORDED`;
    }

    if (advices.length === 0) {
      listContainer.innerHTML = "";
      if (emptyState) emptyState.style.display = "flex";
      return;
    }

    if (emptyState) emptyState.style.display = "none";

    listContainer.innerHTML = advices.map(a => {
      const timeStr = Renderer.formatFullDateTime(a.timestamp);
      return `
        <div class="cbt-advice-card" data-advice-id="${a.id}">
          <div class="cbt-advice-top">
            <span class="cbt-advice-tag">✦ CBT CONSULTATION · ${timeStr}</span>
            <div class="cbt-advice-actions">
              <button type="button" class="btn-cbt-edit" data-advice-id="${a.id}" title="Edit / Refine Lines">
                <svg viewBox="0 0 24 24" style="width: 11px; height: 11px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                <span style="font-size: 9.5px; font-weight: 700; margin-left: 3px;">EDIT</span>
              </button>
              <button type="button" class="btn-cbt-delete" data-advice-id="${a.id}" title="Delete Advice Session">✕</button>
            </div>
          </div>
          <div class="cbt-advice-body">${Renderer.render(a.content)}</div>
        </div>
      `;
    }).join("");
  },

  openAdviceEditor(cardEl, adviceId) {
    if (!cardEl) return;
    const advices = DB.getCbtAdvices();
    const advice = advices.find(a => a.id === adviceId);
    if (!advice) return;

    const bodyEl = cardEl.querySelector(".cbt-advice-body");
    if (!bodyEl || bodyEl.querySelector(".cbt-advice-edit-box")) return;

    const escapedContent = Renderer.escapeHtml(advice.content);
    bodyEl.innerHTML = `
      <div class="cbt-advice-edit-box">
        <span style="font-family: var(--font-sans); font-size: 9.5px; font-weight: 700; color: var(--ink-muted); text-transform: uppercase;">Edit recommendations or delete lines:</span>
        <textarea class="cbt-advice-textarea" placeholder="Edit CBT advice...">${escapedContent}</textarea>
        <div class="cbt-advice-edit-actions">
          <button type="button" class="btn-retro btn-cbt-cancel" data-advice-id="${adviceId}">CANCEL</button>
          <button type="button" class="btn-retro active btn-cbt-save" data-advice-id="${adviceId}">SAVE CHANGES</button>
        </div>
      </div>
    `;

    const textarea = bodyEl.querySelector(".cbt-advice-textarea");
    if (textarea) {
      initTextareaAutoResize(textarea);
      textarea.focus();
    }
  }
};

// App Controller
document.addEventListener("DOMContentLoaded", () => {
  // Elements
  const btnUnlock = document.getElementById("btn-unlock");
  const btnHeaderAdd = document.getElementById("btn-header-add");
  const btnToggleAnnotations = document.getElementById("btn-toggle-annotations");
  const btnSyncAnnotations = document.getElementById("btn-sync-annotations");
  const observeControlGroup = document.getElementById("observe-control-group");
  const btnSettings = document.getElementById("btn-settings");
  const btnHeaderLogout = document.getElementById("btn-header-logout");
  const headerLogoutGroup = document.getElementById("header-logout-group");
  const welcomeState = document.getElementById("welcome-state");
  const feedLoadingState = document.getElementById("feed-loading-state");
  const timelineFeed = document.getElementById("timeline-feed");
  const btnRecordNew = document.getElementById("btn-record-new");

  // New slot entry elements
  const newEntryRow = document.getElementById("new-entry-row");
  const newDateDay = document.getElementById("new-date-day");
  const newDateYear = document.getElementById("new-date-year");
  const newTextarea = document.getElementById("new-textarea");
  const newCardLoading = document.getElementById("new-card-loading");
  const btnNewCancel = document.getElementById("btn-new-cancel");
  const btnNewDone = document.getElementById("btn-new-done");
  const btnNewImage = document.getElementById("btn-new-image");
  const btnNewSpeech = document.getElementById("btn-new-speech");
  const globalImageInput = document.getElementById("global-image-input");
  let activeEditingTextarea = null;

  // Floating Context Redact & Unredact
  const btnFloatingRedact = document.getElementById("btn-floating-redact");
  const btnFloatingUnredact = document.getElementById("btn-floating-unredact");

  // Settings Modal elements
  const modalSettings = document.getElementById("modal-settings");
  const btnCloseSettings = document.getElementById("btn-close-settings");
  const settingsForm = document.getElementById("settings-form");
  const settingsApiKey = document.getElementById("settings-api-key");
  const settingsModel = document.getElementById("settings-model");
  const settingsPsychModel = document.getElementById("settings-psych-model");
  const settingsSystemInstruction = document.getElementById("settings-system-instruction");
  const settingsRetryDelay = document.getElementById("settings-retry-delay");
  const btnResetSettings = document.getElementById("btn-reset-settings");
  const btnSignOut = document.getElementById("btn-sign-out");
  const btnExportBackup = document.getElementById("btn-export-backup");
  const btnImportBackupTrigger = document.getElementById("btn-import-backup-trigger");
  const btnForceCloudSync = document.getElementById("btn-force-cloud-sync");
  const backupFileInput = document.getElementById("backup-file-input");

  if (btnForceCloudSync) {
    btnForceCloudSync.addEventListener("click", async () => {
      if (!auth || !auth.currentUser) {
        UI.showAlert("Please unlock your journal with Google Sign-In first to sync to cloud.", "LOGIN REQUIRED");
        return;
      }
      btnForceCloudSync.disabled = true;
      btnForceCloudSync.textContent = "SYNCING...";
      try {
        await DB.syncAllToCloud();
        UI.showNotification("✦ Cloud sync complete! All entries and photos updated.");
      } catch (err) {
        UI.showAlert("Sync failed: " + err.message, "SYNC ERROR");
      } finally {
        btnForceCloudSync.disabled = false;
        btnForceCloudSync.textContent = "SYNC TO CLOUD";
      }
    });
  }

  // States
  let activeSelection = null;
  let activeUnredactTarget = null;
  let isTranscribing = false;

  // Initialize
  async function init() {
    // Free up any previous bloated snapshot vault from localStorage quota
    try {
      const rawVault = localStorage.getItem("ej_journal_snapshot_archive");
      if (rawVault && rawVault.length > 100000) {
        localStorage.removeItem("ej_journal_snapshot_archive");
      }
    } catch(e) {}

    // 0. INSTANT LOCAL HYDRATION (0ms - Render cached feed immediately so page never waits on network)
    reminisceUnlocked = sessionStorage.getItem("ej_reminisce_unlocked") === "true";
    applyModeUI();
    renderTimeline();

    await DB.initFirebase();
    
    // Auto login session verification
    if (auth) {
      window.Firebase.onAuthStateChanged(auth, async (user) => {
        if (user && ownerEmail) {
          const userEmail = (user.email || "").toLowerCase().trim();
          const configuredOwner = (ownerEmail || "").toLowerCase().trim();
          
          if (userEmail === configuredOwner) {
            reminisceUnlocked = true;
            sessionStorage.setItem("ej_reminisce_unlocked", "true");
            applyModeUI();
            renderTimeline(); // Immediate render of private local cache
            
            await DB.fetchCloudSettings();
            await DB.fetchPrivateCloudEntries(() => {
              renderTimeline();
            });
            isInitialCloudFetchComplete = true;
            renderTimeline();
          } else {
            await window.Firebase.signOut(auth);
            reminisceUnlocked = false;
            sessionStorage.removeItem("ej_reminisce_unlocked");
            UI.showAlert(`Access denied: Signed in as '${user.email}', but only the owner ('${ownerEmail}') can unlock this journal.`, "UNAUTHORIZED ACCOUNT");
            applyModeUI();
            renderTimeline();
          }
        } else if (!user) {
          if (sessionStorage.getItem("ej_reminisce_unlocked") !== "true") {
            reminisceUnlocked = false;
            applyModeUI();
            renderTimeline();
          }
        }
      });
    } else {
      // Offline mode fallback using sessionStorage
      reminisceUnlocked = sessionStorage.getItem("ej_reminisce_unlocked") === "true";
      applyModeUI();
      renderTimeline();
    }

    // Public streaming callback
    await DB.fetchPublicCloudEntries(() => {
      if (!reminisceUnlocked) {
        renderTimeline();
      }
    });
    isInitialCloudFetchComplete = true;
    renderTimeline();
    loadSettingsIntoForm();
    setupEventListeners();
  }



  // Toggle UI layouts based on modes
  function applyModeUI() {
    const btnOpenCbtAdvices = document.getElementById("btn-open-cbt-advices");
    if (reminisceUnlocked) {
      document.body.classList.remove("gander-mode");
      btnUnlock.style.display = "none";
      if (btnHeaderAdd) btnHeaderAdd.style.display = "inline-flex";
      if (observeControlGroup) observeControlGroup.style.display = "inline-flex";
      if (btnOpenCbtAdvices) btnOpenCbtAdvices.style.display = "inline-flex";
      btnSettings.style.display = "flex";
      if (headerLogoutGroup) headerLogoutGroup.style.display = "flex";

      // Restore saved annotations preference
      const savedAnnotationsPref = localStorage.getItem("ej_show_annotations") === "true";
      if (savedAnnotationsPref) {
        document.body.classList.add("show-annotations");
        if (btnToggleAnnotations) btnToggleAnnotations.classList.add("active");
      }
    } else {
      document.body.classList.add("gander-mode");
      btnUnlock.style.display = "flex";
      if (btnHeaderAdd) btnHeaderAdd.style.display = "none";
      if (observeControlGroup) observeControlGroup.style.display = "none";
      if (btnOpenCbtAdvices) btnOpenCbtAdvices.style.display = "none";
      btnSettings.style.display = "none";
      if (headerLogoutGroup) headerLogoutGroup.style.display = "none";
      document.body.classList.remove("show-annotations");

      // Close input form on logout
      if (newEntryRow) newEntryRow.style.display = "none";
      if (newTextarea) newTextarea.value = "";
      localStorage.removeItem("ej_draft_new_entry");
      hideFloatingRedact();
    }
  }

  // Load Settings
  function loadSettingsIntoForm() {
    const settings = DB.getSettings();
    settingsSystemInstruction.value = settings.systemInstruction;
    settingsApiKey.value = settings.apiKey || "";
    settingsModel.value = settings.model || "gemini-2.5-flash";
    if (settingsPsychModel) {
      settingsPsychModel.value = settings.psychModel || "gemini-3.1-pro-preview";
    }
  }

  let renderToken = 0;

  // Render list of entries with rock-solid scroll preservation
  function renderTimeline(anchorCardId = null) {
    const savedScrollY = window.scrollY;
    renderToken++;
    const currentToken = renderToken;

    const entries = reminisceUnlocked ? DB.getPrivateEntries() : DB.getPublicEntries();
    
    if (!entries || entries.length === 0) {
      if (!isInitialCloudFetchComplete) {
        if (feedLoadingState) feedLoadingState.style.display = "flex";
        if (welcomeState) welcomeState.style.display = "none";
      } else {
        if (feedLoadingState) feedLoadingState.style.display = "none";
        if (welcomeState) welcomeState.style.display = "block";
      }
      timelineFeed.innerHTML = "";
      return;
    }

    if (welcomeState) welcomeState.style.display = "none";
    if (feedLoadingState) feedLoadingState.style.display = "none";

    // Sort entries strictly newest first (by date or createdAt descending)
    entries.sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0));

    function createRowElement(entry) {
      const row = document.createElement("div");
      row.className = "timeline-row";
      row.dataset.id = entry.id;

      const dateParts = Renderer.getDateParts(entry.date || entry.createdAt);
      const formattedTime = Renderer.formatTime(entry.date || entry.createdAt);
      const formattedEdited = Renderer.formatFullDateTime(entry.updatedAt);
      const renderText = reminisceUnlocked 
        ? (entry.victorianContent || entry.rawContent || entry.publicContent || "") 
        : (entry.publicContent || entry.victorianContent || entry.rawContent || "");
      const editInitialVal = reminisceUnlocked ? (entry.victorianContent || entry.rawContent || entry.publicContent || "") : "";

      const hasContent = typeof entry.rawContent === "string" && typeof entry.victorianContent === "string" && entry.rawContent.trim().length > 0;
      const isDirectText = Boolean(renderText && renderText.trim().length > 0) && entry.isRawFallback === true;
      const directBadgeHtml = (reminisceUnlocked && isDirectText) ? `<span class="raw-text-badge" title="Direct raw reflection (untranscribed)">✦ DIRECT TEXT</span>` : "";

      const annotationPanelHtml = reminisceUnlocked ? `
        <div class="entry-annotation-panel">
          ${PsychEngine.renderPanelContent(entry)}
        </div>
      ` : "";

      const bodyHtml = (renderText && renderText.trim().length > 0)
        ? Renderer.render(renderText)
        : `<span style="color: var(--ink-muted); font-style: italic; font-size: 13px; opacity: 0.6;">(Empty reflection — click ··· to edit or discard)</span>`;

      row.innerHTML = `
        <div class="timeline-date">
          <span class="date-day">${dateParts.monthDay}</span>
          <span class="date-year">${dateParts.year}</span>
        </div>
        <div class="timeline-node-container">
          <div class="timeline-node"></div>
        </div>
        <div class="timeline-content">
          <!-- VIEW STATE -->
          <div class="card-view-state">
            <div class="entry-card-header">
              <span class="entry-timestamp">${formattedTime}</span>
              <button class="btn-more">...</button>
              <div class="context-menu">
                <button class="context-menu-item btn-card-edit-trigger" data-id="${entry.id}">Edit</button>
                <button class="context-menu-item btn-card-delete" data-id="${entry.id}">Discard</button>
              </div>
            </div>
            <div class="entry-body card-body-text victorian">${bodyHtml}</div>
            <div class="entry-card-footer" style="display: flex; justify-content: space-between; align-items: center;">
              <span>Edited ${formattedEdited}</span>
              ${directBadgeHtml}
            </div>
          </div>

          <!-- EDIT STATE -->
          <div class="card-edit-state" style="display: none;" data-mode="rewrite">
            <div class="edit-card">
              <div class="edit-mode-toggle">
                <button type="button" class="btn-toggle-edit" data-mode="raw">RAW TEXT</button>
                <button type="button" class="btn-toggle-edit active" data-mode="rewrite">REWRITE</button>
              </div>
              <div class="edit-label">JOURNAL REWRITE</div>
              <textarea class="edit-textarea card-edit-textarea" placeholder="enter your recollections">${editInitialVal}</textarea>
              
              <!-- Card Inner Loader -->
              <div class="card-loading card-edit-loading" style="display: none;">
                <span class="loading-text">Transcribing entry...</span>
                <div class="loading-bar"></div>
              </div>

              <div class="edit-actions">
                <button type="button" class="btn-text btn-card-image-upload" data-id="${entry.id}" style="display: inline-flex; align-items: center; gap: 4px;">
                  <svg class="lucide-image-icon" viewBox="0 0 24 24" style="width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
                  <span>IMAGE</span>
                </button>
                <button class="btn-text btn-card-edit-cancel" data-id="${entry.id}">CANCEL</button>
                <button class="btn-pill btn-card-edit-done active" data-id="${entry.id}">DONE</button>
              </div>
            </div>
          </div>
        </div>
        ${annotationPanelHtml}
      `;
      return row;
    }

    // Build all row elements in an in-memory document fragment
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < entries.length; i++) {
      fragment.appendChild(createRowElement(entries[i]));
    }

    // Single DOM update to prevent height collapse
    timelineFeed.innerHTML = "";
    timelineFeed.appendChild(fragment);

    // Seamless scroll position preservation
    if (anchorCardId) {
      const targetEl = document.querySelector(`.timeline-row[data-id="${anchorCardId}"]`);
      if (targetEl) {
        targetEl.scrollIntoView({ block: "nearest", behavior: "instant" });
      } else if (savedScrollY > 0) {
        window.scrollTo({ top: savedScrollY, behavior: "instant" });
      }
    } else if (savedScrollY > 0) {
      window.scrollTo({ top: savedScrollY, behavior: "instant" });
    }
  }

  // Open Composition Box at top of timeline
  function openComposer() {
    if (!reminisceUnlocked) return;

    newEntryRow.style.display = "grid";
    newTextarea.focus();
    
    if (window.getSelection) {
      window.getSelection().removeAllRanges();
    }
    hideFloatingRedact();

    initTextareaAutoResize(newTextarea);
    
    const parts = Renderer.getDateParts(new Date());
    newDateDay.textContent = parts.monthDay;
    newDateYear.textContent = parts.year;

    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  if (btnHeaderAdd) {
    btnHeaderAdd.addEventListener("click", openComposer);
  }
  if (btnRecordNew) {
    btnRecordNew.addEventListener("click", openComposer);
  }

  // Auto-save draft protection as you type or dictate
  newTextarea.addEventListener("input", () => {
    localStorage.setItem("ej_draft_new_entry", newTextarea.value);
  });

  // Restore saved draft if present on startup
  const savedDraft = localStorage.getItem("ej_draft_new_entry");
  if (savedDraft && savedDraft.trim()) {
    newTextarea.value = savedDraft;
    newEntryRow.style.display = "grid";
    initTextareaAutoResize(newTextarea);
  }

  // Cancel Composing slot
  btnNewCancel.addEventListener("click", () => {
    newEntryRow.style.display = "none";
    newTextarea.value = "";
    localStorage.removeItem("ej_draft_new_entry");
    hideFloatingRedact();
  });

  // Submit Composing Slot
  btnNewDone.addEventListener("click", async () => {
    if (isTranscribing || !reminisceUnlocked) return;

    const rawContent = newTextarea.value.trim();
    if (!rawContent) {
      UI.showNotification("Please record some modern text first.");
      return;
    }

    isTranscribing = true;
    btnNewDone.disabled = true;
    btnNewCancel.disabled = true;
    newCardLoading.style.display = "flex";
    const loadingTextEl = newCardLoading.querySelector(".loading-text");
    if (loadingTextEl) loadingTextEl.textContent = "Transcribing entry...";

    let rewritten = rawContent;
    let isFallback = false;
    try {
      rewritten = await AIEngine.rewrite(rawContent, (statusText) => {
        if (loadingTextEl) loadingTextEl.textContent = statusText;
      });
    } catch (e) {
      console.warn("AI rewrite fallback to direct text:", e);
      isFallback = true;
      rewritten = rawContent;
      UI.showAlert(`AI Transcription could not be completed (${e.message}). Saved as raw reflection.`, "TRANSCRIPTION NOTICE");
    }

    try {
      const newId = "ej-" + Date.now();
      const newEntryObj = {
        id: newId,
        date: new Date().toISOString(),
        isRawFallback: isFallback
      };

      await DB.saveEntry(newEntryObj, rawContent, rewritten);
      
      newTextarea.value = "";
      localStorage.removeItem("ej_draft_new_entry");
      newCardLoading.style.display = "none";
      newEntryRow.style.display = "none";
      
      isTranscribing = false;
      btnNewDone.disabled = false;
      btnNewCancel.disabled = false;

      renderTimeline();
      UI.showNotification(isFallback ? "Raw reflection recorded." : "New reflection recorded.");
    } catch (e) {
      console.error("Save entry error:", e);
      UI.showNotification(e.message || "Failed to save entry.");
      isTranscribing = false;
      btnNewDone.disabled = false;
      btnNewCancel.disabled = false;
      newCardLoading.style.display = "none";
    }
  });

  // Text selection listener for Victorian view-mode redactions (Mobile + Desktop touch support)
  function handleTextSelection(e) {
    if (!reminisceUnlocked) return;

    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      if (!activeUnredactTarget) hideFloatingRedact();
      return;
    }

    const selectedText = selection.toString().trim();
    if (!selectedText) {
      if (!activeUnredactTarget) hideFloatingRedact();
      return;
    }

    const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (!range) return;

    const containerNode = range.commonAncestorContainer;
    const parentEl = containerNode.nodeType === 3 ? containerNode.parentElement : containerNode;
    const entryBody = parentEl ? parentEl.closest(".entry-body") : null;
    if (!entryBody) {
      if (!activeUnredactTarget) hideFloatingRedact();
      return;
    }

    const row = parentEl.closest(".timeline-row");
    if (!row) {
      if (!activeUnredactTarget) hideFloatingRedact();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (!rect || rect.width === 0) return;

    activeSelection = {
      cardId: row.dataset.id,
      text: selectedText
    };

    const btnWidth = 140;
    let leftPos = rect.left + window.scrollX + (rect.width / 2) - (btnWidth / 2);
    leftPos = Math.max(10, Math.min(leftPos, window.innerWidth - btnWidth - 10));

    const isTouchMobile = ('ontouchstart' in window) || (window.innerWidth <= 768);
    let topPos;
    if (isTouchMobile || (rect.top - 50 < 10)) {
      topPos = rect.bottom + window.scrollY + 10;
    } else {
      topPos = rect.top + window.scrollY - 44;
    }

    if (btnFloatingUnredact) btnFloatingUnredact.style.display = "none";
    btnFloatingRedact.style.left = `${leftPos}px`;
    btnFloatingRedact.style.top = `${topPos}px`;
    btnFloatingRedact.style.display = "block";
  }

  function hideFloatingRedact() {
    if (btnFloatingRedact) btnFloatingRedact.style.display = "none";
    if (btnFloatingUnredact) btnFloatingUnredact.style.display = "none";
    activeSelection = null;
    activeUnredactTarget = null;
  }

  // Helper to normalize quotes, entities, and multiline lists for reliable text selection matching
  function findMatchingSubstring(fullText, target) {
    if (!fullText || !target) return null;
    if (fullText.includes(target)) return target;

    // 1. Normalize non-breaking spaces (\u00A0) and carriage returns
    const cleanTarget = target.replace(/\u00A0/g, " ").replace(/\r\n/g, "\n");
    if (fullText.includes(cleanTarget)) return cleanTarget;

    // 2. Build flexible character-by-character regex pattern (handles quotes, entities, & line breaks in lists)
    let pattern = "";
    for (let i = 0; i < cleanTarget.length; i++) {
      const char = cleanTarget[i];
      if (char === '"' || char === '“' || char === '”') {
        pattern += '(["“”]|&quot;|\\")';
      } else if (char === "'" || char === '‘' || char === '’') {
        pattern += "(['‘’]|&#039;|\\')";
      } else if (char === '&') {
        pattern += "(&|&amp;)";
      } else if (/\s/.test(char)) {
        pattern += "[\\s\\n\\r\\u00A0]+";
      } else if (/[.*+?^${}()|[\]\\]/.test(char)) {
        pattern += "\\" + char;
      } else {
        pattern += char;
      }
    }

    try {
      const regex = new RegExp(pattern, "i");
      const match = fullText.match(regex);
      if (match) return match[0];
    } catch(e) {}

    // 3. Normalized index fallback search for multiline quote lists
    try {
      const normVictorian = fullText.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\u00A0/g, " ");
      const normTarget = cleanTarget.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\u00A0/g, " ");
      const idx = normVictorian.indexOf(normTarget);
      if (idx !== -1) {
        return fullText.slice(idx, idx + cleanTarget.length);
      }
    } catch(e) {}

    return null;
  }

  // Redact action handler
  const performRedaction = async (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }

    if (!activeSelection || !reminisceUnlocked) return;

    const { cardId, text } = activeSelection;
    const entry = DB.getPrivateEntries().find(e => e.id === cardId);
    
    if (entry) {
      const matchText = findMatchingSubstring(entry.victorianContent, text);
      if (matchText) {
        entry.victorianContent = entry.victorianContent.replace(matchText, `||${matchText}||`);
        await DB.saveEntry(entry, entry.rawContent, entry.victorianContent, false);
        renderTimeline(entry.id);
        UI.showNotification("Secret redacted.");
      } else {
        UI.showNotification("Highlighted text mismatch. Try again.");
      }
    } else {
      UI.showNotification("Highlighted text mismatch. Try again.");
    }

    if (window.getSelection) {
      window.getSelection().removeAllRanges();
    }
    hideFloatingRedact();
  };

  btnFloatingRedact.addEventListener("mousedown", performRedaction);
  btnFloatingRedact.addEventListener("touchstart", performRedaction);

  // Unredact action handler (Floating Button)
  const performUnredaction = async (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }

    if (!activeUnredactTarget || !reminisceUnlocked) return;

    const { cardId, secretText } = activeUnredactTarget;
    const entry = DB.getPrivateEntries().find(e => e.id === cardId);
    if (entry) {
      const matchText = findMatchingSubstring(entry.victorianContent, `||${secretText}||`) || `||${secretText}||`;
      let matchTarget = null;
      if (entry.victorianContent.includes(matchText)) {
        matchTarget = matchText;
      } else if (entry.victorianContent.includes(secretText)) {
        matchTarget = secretText;
      }

      if (matchTarget) {
        let cleanUnredacted = matchTarget.replace(/^\|\|/, "").replace(/\|\|$/, "");

        // If the secret consists purely of █ mask characters or placeholder, DO NOT turn it into literal █ characters!
        if (/^[\s█]+$/.test(cleanUnredacted) || cleanUnredacted === "[REDACTED_IMAGE]") {
          // 1. Try finding original unmasked secret in rawContent if available
          let restored = findCorrespondingRawSecret(entry.rawContent, entry.victorianContent, matchTarget);
          if (!restored) {
            // 2. Prompt user to restore original text
            restored = prompt("This secret was masked in an earlier session. Enter the unredacted text to restore:", "");
          }
          if (restored && restored.trim() !== "") {
            cleanUnredacted = restored.trim();
          } else {
            // User cancelled or left empty: keep secret safely redacted
            UI.showNotification("Unredaction cancelled.");
            hideFloatingRedact();
            return;
          }
        }

        entry.victorianContent = entry.victorianContent.replace(matchTarget, cleanUnredacted);
        if (entry.rawContent) {
          if (entry.rawContent.includes(matchTarget)) {
            entry.rawContent = entry.rawContent.replace(matchTarget, cleanUnredacted);
          } else if (entry.rawContent.includes(secretText) && /^[\s█]+$/.test(secretText)) {
            entry.rawContent = entry.rawContent.replace(secretText, cleanUnredacted);
          }
        }
        await DB.saveEntry(entry, entry.rawContent, entry.victorianContent);
        renderTimeline();
        UI.showNotification("Secret unredacted.");
      }
    }

    hideFloatingRedact();
  };

  if (btnFloatingUnredact) {
    btnFloatingUnredact.addEventListener("mousedown", performUnredaction);
    btnFloatingUnredact.addEventListener("touchstart", performUnredaction);
  }

  // Timeline events delegation (clicks)
  timelineFeed.addEventListener("click", async (e) => {
    const row = e.target.closest(".timeline-row");
    if (!row) return;

    const id = row.dataset.id;
    const viewState = row.querySelector(".card-view-state");
    const editState = row.querySelector(".card-edit-state");
    const loadingState = row.querySelector(".card-edit-loading");

    const deleteBtn = e.target.closest(".btn-card-delete");
    const editTriggerBtn = e.target.closest(".btn-card-edit-trigger");
    const cancelBtn = e.target.closest(".btn-card-edit-cancel");
    const doneBtn = e.target.closest(".btn-card-edit-done");
    const moreBtn = e.target.closest(".btn-more");
    const toggleEditBtn = e.target.closest(".btn-toggle-edit");
    const imageUploadBtn = e.target.closest(".btn-card-image-upload");

    if (imageUploadBtn && reminisceUnlocked) {
      e.stopPropagation();
      const textarea = editState.querySelector(".card-edit-textarea");
      activeEditingTextarea = textarea;
      if (globalImageInput) {
        globalImageInput.value = "";
        globalImageInput.click();
      }
      return;
    }

    if (deleteBtn && reminisceUnlocked) {
      e.stopPropagation();
      document.querySelectorAll(".context-menu").forEach(m => m.classList.remove("active"));
      const confirmed = await UI.showConfirm("Discard this reflection forever?");
      if (confirmed) {
        await DB.deleteEntry(id);
        renderTimeline();
      }
    } else if (editTriggerBtn && reminisceUnlocked) {
      e.stopPropagation();
      document.querySelectorAll(".context-menu").forEach(m => m.classList.remove("active"));
      openEditor(row);
    } else if (cancelBtn) {
      e.stopPropagation();
      editState.style.display = "none";
      viewState.style.display = "block";
      
      const node = row.querySelector(".timeline-node-container div");
      node.className = "timeline-node";

      hideFloatingRedact();
    } else if (moreBtn && reminisceUnlocked) {
      e.stopPropagation();
      document.querySelectorAll(".context-menu").forEach(m => m.classList.remove("active"));
      const menu = row.querySelector(".context-menu");
      menu.classList.toggle("active");
    } else if (toggleEditBtn) {
      e.stopPropagation();
      const currentMode = editState.dataset.mode;
      const clickedMode = toggleEditBtn.dataset.mode;
      if (currentMode === clickedMode) return;

      const textarea = editState.querySelector(".card-edit-textarea");
      const entry = DB.getPrivateEntries().find(e => e.id === id);

      if (clickedMode === "rewrite") {
        editState.dataset.tempRaw = textarea.value;
        textarea.value = entry.victorianContent;
        editState.querySelector(".edit-label").textContent = "JOURNAL REWRITE";
      } else {
        textarea.value = editState.dataset.tempRaw || entry.rawContent;
        editState.querySelector(".edit-label").textContent = "JOURNAL ENTRY";
      }

      editState.dataset.mode = clickedMode;
      editState.querySelectorAll(".btn-toggle-edit").forEach(btn => btn.classList.remove("active"));
      toggleEditBtn.classList.add("active");
      
      textarea.style.height = "auto";
      textarea.style.height = textarea.scrollHeight + "px";
    } else if (doneBtn && reminisceUnlocked) {
      e.stopPropagation();
      if (isTranscribing) return;

      try {
        const textarea = editState.querySelector(".card-edit-textarea");
        const updatedValue = textarea ? textarea.value.trim() : "";
        const activeMode = editState.dataset.mode || "rewrite";

        if (!updatedValue) {
          UI.showNotification("The reflection cannot be empty.");
          return;
        }

        const allPrivate = DB.getPrivateEntries();
        let entry = allPrivate.find(e => e && String(e.id) === String(id));
        if (!entry) {
          const allPublic = DB.getPublicEntries();
          entry = allPublic.find(e => e && String(e.id) === String(id));
        }
        if (!entry) {
          entry = { id: id, date: new Date().toISOString() };
        }

        if (activeMode === "raw") {
          // Compare raw text ignoring image tags, whitespace, and punctuation (e.g. adding a period) to check if actual words changed
          const cleanOriginal = (entry.rawContent || "").replace(/!\[.*?\]\([^)]+\)/g, "");
          const cleanUpdated = updatedValue.replace(/!\[.*?\]\([^)]+\)/g, "");

          const wordsOriginal = cleanOriginal.toLowerCase().replace(/[^\w]/g, "");
          const wordsUpdated = cleanUpdated.toLowerCase().replace(/[^\w]/g, "");
          const wordsUnchanged = (wordsOriginal === wordsUpdated);

          if (wordsUnchanged) {
            // Punctuation, whitespace, or formatting edit: skip Gemini API call and save formatting directly
            await DB.saveEntry(entry, updatedValue, entry.victorianContent);
            renderTimeline(entry.id);
            UI.showNotification("Reflection updated.");
            return;
          }

          const currentCancelBtn = editState.querySelector(".btn-card-edit-cancel");
          const currentDoneBtn = editState.querySelector(".btn-card-edit-done");

          isTranscribing = true;
          if (currentDoneBtn) currentDoneBtn.disabled = true;
          if (currentCancelBtn) currentCancelBtn.disabled = true;
          if (loadingState) loadingState.style.display = "flex";

          let rewritten = updatedValue;
          try {
            rewritten = await AIEngine.rewrite(updatedValue);
          } catch(err) {
            console.warn("Edit rewrite fallback to direct text:", err);
          }

          try {
            await DB.saveEntry(entry, updatedValue, rewritten);
            renderTimeline(entry.id);
            UI.showNotification("Reflection updated.");
          } catch(err) {
            console.error("Edit save error:", err);
            UI.showNotification(err.message || "Rewrite failed.");
          } finally {
            isTranscribing = false;
            if (currentDoneBtn) currentDoneBtn.disabled = false;
            if (currentCancelBtn) currentCancelBtn.disabled = false;
            if (loadingState) loadingState.style.display = "none";
          }
        } else {
          // Save manual rewrite override
          const rawContent = updatedValue;
          entry.isRawFallback = false;
          await DB.saveEntry(entry, rawContent, updatedValue);
          
          editState.style.display = "none";
          viewState.style.display = "block";
          
          const node = row.querySelector(".timeline-node-container div");
          if (node) node.className = "timeline-node";
          
          renderTimeline(entry.id);
          UI.showNotification("Reflection updated.");
        }
      } catch (err) {
        console.error("Error saving card edit:", err);
        UI.showAlert("Error saving edit: " + (err.message || err), "EDIT FAILED");
      }
    }
  });

  // Helper to open existing entry card in edit mode
  function openEditor(row) {
    isTranscribing = false;
    const viewState = row.querySelector(".card-view-state");
    const editState = row.querySelector(".card-edit-state");
    const textarea = editState.querySelector(".card-edit-textarea");
    
    const node = row.querySelector(".timeline-node-container div");
    if (node) node.className = "dashed-node";

    window.getSelection().removeAllRanges();
    hideFloatingRedact();

    const allPrivate = DB.getPrivateEntries();
    const entry = allPrivate.find(e => e && String(e.id) === String(row.dataset.id));

    editState.dataset.mode = "rewrite";
    editState.querySelectorAll(".btn-toggle-edit").forEach(btn => btn.classList.remove("active"));
    const rewriteBtn = editState.querySelector('.btn-toggle-edit[data-mode="rewrite"]');
    if (rewriteBtn) rewriteBtn.classList.add("active");
    const label = editState.querySelector(".edit-label");
    if (label) label.textContent = "JOURNAL REWRITE";

    let initialText = entry ? (entry.victorianContent || entry.rawContent || "") : "";
    initialText = initialText.replace(/!\[.*?\]\((data:image\/[^)]+)\)/g, (match, dataUrl) => {
      const imgId = "img-" + Date.now() + "-" + Math.random().toString(36).substring(2, 7);
      tempImageStore[imgId] = dataUrl;
      return `![attached-image](${imgId})`;
    });

    textarea.value = initialText;
    editState.dataset.tempRaw = entry ? (entry.rawContent || "") : "";

    viewState.style.display = "none";
    editState.style.display = "block";
    textarea.focus();

    initTextareaAutoResize(textarea);
  }

  // Helper to open specific psychologist note in edit mode
  function openNoteEditor(noteItem, entryId, noteId) {
    if (!noteItem || !reminisceUnlocked) return;
    const cleanEntryId = canonicalId(entryId);
    const privateEntries = DB.getPrivateEntries();
    const entry = privateEntries.find(ent => canonicalId(ent.id) === cleanEntryId);
    if (!entry || !entry.psychAnnotations) return;
    const noteObj = entry.psychAnnotations.find(n => n.id === noteId);
    if (!noteObj) return;

    const bodyEl = noteItem.querySelector(".psych-note-body");
    if (!bodyEl) return;

    // If already editing, don't re-create
    if (bodyEl.querySelector(".psych-note-edit-box")) return;

    const escapedNote = Renderer.escapeHtml(noteObj.note);
    bodyEl.innerHTML = `
      <div class="psych-note-edit-box">
        <textarea class="psych-note-textarea" placeholder="Edit observation...">${escapedNote}</textarea>
        <div class="psych-note-edit-actions">
          <button type="button" class="btn-note-cancel" data-entry-id="${cleanEntryId}" data-note-id="${noteId}">CANCEL</button>
          <button type="button" class="btn-note-save" data-entry-id="${cleanEntryId}" data-note-id="${noteId}">DONE</button>
        </div>
      </div>
    `;
    const textarea = bodyEl.querySelector(".psych-note-textarea");
    if (textarea) {
      initTextareaAutoResize(textarea);
      textarea.focus();
      const len = textarea.value.length;
      textarea.setSelectionRange(len, len);
    }
  }

  // Double click handler: separate journal entry card vs psychologist note
  timelineFeed.addEventListener("dblclick", (e) => {
    if (!reminisceUnlocked) return;

    // 1. If double-clicked inside an annotation note: edit the note!
    const noteItem = e.target.closest(".psych-note-item");
    if (noteItem) {
      e.stopPropagation();
      e.preventDefault();
      const deleteBtn = noteItem.querySelector(".btn-delete-note") || noteItem.querySelector(".btn-edit-note");
      const entryId = deleteBtn ? deleteBtn.dataset.entryId : (noteItem.closest(".timeline-row") ? noteItem.closest(".timeline-row").dataset.id : null);
      const noteId = noteItem.dataset.noteId || (deleteBtn ? deleteBtn.dataset.noteId : null);
      if (entryId && noteId) {
        openNoteEditor(noteItem, entryId, noteId);
      }
      return;
    }

    // 2. If double-clicked anywhere else in the annotation panel, do nothing
    if (e.target.closest(".entry-annotation-panel")) return;

    // 3. Otherwise: double-clicked the main journal card -> edit the reflection
    const row = e.target.closest(".timeline-row");
    if (!row) return;

    if (e.target.closest(".entry-card-header") || e.target.closest(".entry-card-footer") ||
        row.querySelector(".card-edit-state").style.display === "block") return;

    openEditor(row);
  });

  // Highlight selection listeners (Desktop + Mobile touch support)
  document.addEventListener("mouseup", handleTextSelection);
  document.addEventListener("keyup", handleTextSelection);
  document.addEventListener("touchend", handleTextSelection);
  document.addEventListener("selectionchange", handleTextSelection);

  // Header logout button click handler
  if (btnHeaderLogout) {
    btnHeaderLogout.addEventListener("click", async () => {
      reminisceUnlocked = false;
      sessionStorage.removeItem("ej_reminisce_unlocked");
      if (auth) {
        try {
          await window.Firebase.signOut(auth);
        } catch(e) {}
      }
      applyModeUI();
      renderTimeline();
      UI.showNotification("Logged out of journal.");
    });
  }

  // Voice Dictation Module (Web Speech API with Fallback & Visual Indicator)
  let activeRecognition = null;
  let isDictating = false;

  function setupVoiceDictation(btnElement, textareaElement) {
    if (!btnElement || !textareaElement) return;
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      btnElement.addEventListener("click", () => {
        UI.showNotification("Voice dictation is not supported by your browser. Try Chrome, Edge, or Safari.");
      });
      return;
    }

    btnElement.addEventListener("click", () => {
      if (isDictating) {
        if (activeRecognition) {
          try { activeRecognition.stop(); } catch(e) {}
        }
        return;
      }

      try {
        const recognition = new SpeechRecognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = navigator.language || "en-US";

        let lastInterimLength = 0;

        recognition.onstart = () => {
          isDictating = true;
          activeRecognition = recognition;
          btnElement.classList.add("dictating");
          btnElement.innerHTML = `🔴 LISTENING...`;
          UI.showNotification("Listening... Speak your entry naturally.");
        };

        recognition.onresult = (e) => {
          let interimTranscript = "";
          let finalTranscript = "";

          for (let i = e.resultIndex; i < e.results.length; ++i) {
            if (e.results[i].isFinal) {
              finalTranscript += e.results[i][0].transcript;
            } else {
              interimTranscript += e.results[i][0].transcript;
            }
          }

          if (finalTranscript) {
            if (lastInterimLength > 0) {
              textareaElement.value = textareaElement.value.slice(0, -lastInterimLength);
              lastInterimLength = 0;
            }

            let currentVal = textareaElement.value;
            if (currentVal && !currentVal.endsWith(" ") && !currentVal.endsWith("\n")) {
              currentVal += " ";
            }
            textareaElement.value = currentVal + finalTranscript.trim() + " ";
          } else if (interimTranscript) {
            if (lastInterimLength > 0) {
              textareaElement.value = textareaElement.value.slice(0, -lastInterimLength);
            }

            let currentVal = textareaElement.value;
            if (currentVal && !currentVal.endsWith(" ") && !currentVal.endsWith("\n")) {
              currentVal += " ";
            }
            textareaElement.value = currentVal + interimTranscript;
            lastInterimLength = interimTranscript.length;
          }

          textareaElement.style.height = "auto";
          textareaElement.style.height = textareaElement.scrollHeight + "px";
        };

        recognition.onerror = (e) => {
          console.error("Speech recognition error:", e.error);
          if (e.error !== "no-speech" && e.error !== "aborted") {
            UI.showNotification(`Voice error: ${e.error}`);
          }
          stopDictation();
        };

        recognition.onend = () => {
          stopDictation();
        };

        function stopDictation() {
          if (lastInterimLength > 0) {
            textareaElement.value = textareaElement.value.slice(0, -lastInterimLength);
            lastInterimLength = 0;
          }
          isDictating = false;
          activeRecognition = null;
          btnElement.classList.remove("dictating");
          btnElement.innerHTML = `🎤 DICTATE`;
        }

        recognition.start();
      } catch(err) {
        console.error("Dictation start error:", err);
        UI.showNotification("Could not access microphone.");
      }
    });
  }

  // Image Resizing Helper (Updates markdown tag in raw & victorian content)
  async function updateImageWidthInEntry(cardId, container, newWidthStyle) {
    const entry = DB.getPrivateEntries().find(e => e.id === cardId);
    if (!entry) return;

    const targetImgIdx = parseInt(container.dataset.imgIdx || "0", 10);

    const updateWidthInText = (text) => {
      if (!text) return "";
      let currentIdx = 0;
      let replaced = false;

      // 1. Try replacing markdown image tag ![alt](url)
      let updated = text.replace(/!\[([\s\S]*?)\]\(\s*([^)]+)\s*\)/gi, (match, alt, url) => {
        if (currentIdx === targetImgIdx) {
          replaced = true;
          currentIdx++;
          let cleanAlt = alt.replace(/\|w=(\d+px|\d+%)/gi, "").replace(/\|(\d+px|\d+%)/gi, "").trim();
          if (!cleanAlt) cleanAlt = "attached-image";
          return `![${cleanAlt}|w=${newWidthStyle}](${url.trim()})`;
        }
        currentIdx++;
        return match;
      });

      // 2. Fallback: If no markdown tag was matched at targetIdx, replace standalone data:image Base64 URL
      if (!replaced) {
        currentIdx = 0;
        updated = text.replace(/(data:image\/[a-zA-Z0-9\/+;=,-]+)/gi, (match) => {
          if (currentIdx === targetImgIdx) {
            replaced = true;
            currentIdx++;
            return `![attached-image|w=${newWidthStyle}](${match})`;
          }
          currentIdx++;
          return match;
        });
      }

      return updated;
    };

    const updatedRaw = updateWidthInText(entry.rawContent);
    const updatedVictorian = updateWidthInText(entry.victorianContent);

    entry.rawContent = updatedRaw;
    entry.victorianContent = updatedVictorian;

    await DB.saveEntry(entry, updatedRaw, updatedVictorian, false);
    renderTimeline();
    UI.showNotification(`Image resized to ${newWidthStyle}.`);
  }

  // Handle Quick Size Preset Button & Redact Button Clicks
  timelineFeed.addEventListener("click", async (e) => {
    const redactBtn = e.target.closest(".btn-img-redact");
    if (redactBtn && reminisceUnlocked) {
      e.stopPropagation();
      const container = redactBtn.closest(".journal-img-container");
      const row = redactBtn.closest(".timeline-row");
      if (!container || !row) return;

      const cardId = row.dataset.id;
      const entry = DB.getPrivateEntries().find(item => item.id === cardId);
      if (!entry) return;

      const rawTag = decodeURIComponent(redactBtn.dataset.rawTag || "");
      const isRedacted = redactBtn.dataset.isRedacted === "true";

      if (isRedacted) {
        // Unredact image: replace ||rawTag|| with rawTag
        const targetRedacted = `||${rawTag}||`;
        if (entry.victorianContent.includes(targetRedacted)) {
          entry.victorianContent = entry.victorianContent.replace(targetRedacted, rawTag);
        } else {
          // Fallback regex search for redacted image tag
          entry.victorianContent = entry.victorianContent.replace(/\|\|(!\[[\s\S]*?\]\([^)]+\))\|\|/i, "$1");
        }
        UI.showNotification("Image unredacted.");
      } else {
        // Redact image: replace rawTag with ||rawTag||
        if (rawTag && entry.victorianContent.includes(rawTag)) {
          entry.victorianContent = entry.victorianContent.replace(rawTag, `||${rawTag}||`);
        } else {
          // Fallback search for any unredacted image tag in entry
          entry.victorianContent = entry.victorianContent.replace(/(!\[[\s\S]*?\]\([^)]+\))/i, "||$1||");
        }
        UI.showNotification("Image redacted.");
      }

      await DB.saveEntry(entry, entry.rawContent, entry.victorianContent);
      renderTimeline();
      return;
    }

    const sizeBtn = e.target.closest(".btn-img-size");
    if (!sizeBtn || !reminisceUnlocked) return;

    e.stopPropagation();
    const container = sizeBtn.closest(".journal-img-container");
    const row = sizeBtn.closest(".timeline-row");
    if (!container || !row) return;

    const img = container.querySelector(".journal-entry-img");
    const newSize = sizeBtn.dataset.size;
    if (!img || !newSize) return;

    img.style.width = newSize;
    await updateImageWidthInEntry(row.dataset.id, container, newSize);
  });

  // Handle Corner Drag Handle Resizing (Mouse & Touch)
  let isResizingImage = false;
  timelineFeed.addEventListener("mousedown", (e) => {
    const handle = e.target.closest(".img-resize-handle");
    if (!handle || !reminisceUnlocked) return;

    e.preventDefault();
    e.stopPropagation();

    const container = handle.closest(".journal-img-container");
    const row = handle.closest(".timeline-row");
    const img = container ? container.querySelector(".journal-entry-img") : null;
    if (!container || !row || !img) return;

    isResizingImage = true;
    const startX = e.clientX;
    const startWidth = img.getBoundingClientRect().width;
    const parentWidth = container.parentElement ? container.parentElement.getBoundingClientRect().width : window.innerWidth;

    function onMouseMove(moveEvent) {
      if (!isResizingImage) return;
      const deltaX = moveEvent.clientX - startX;
      let newWidth = Math.max(120, Math.min(startWidth + deltaX, parentWidth));
      img.style.width = `${Math.round(newWidth)}px`;
    }

    async function onMouseUp() {
      if (!isResizingImage) return;
      isResizingImage = false;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);

      const finalWidth = `${Math.round(img.getBoundingClientRect().width)}px`;
      await updateImageWidthInEntry(row.dataset.id, container, finalWidth);
    }

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  });

  if (btnNewSpeech && newTextarea) {
    setupVoiceDictation(btnNewSpeech, newTextarea);
  }

  // Handle image upload button click for new composer card
  if (btnNewImage) {
    btnNewImage.addEventListener("click", () => {
      activeEditingTextarea = newTextarea;
      if (globalImageInput) globalImageInput.click();
    });
  }

  // Handle global image input selection
  if (globalImageInput) {
    globalImageInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file || !activeEditingTextarea) return;

      try {
        const compressedDataUrl = await compressImage(file);
        insertImageTagAtCursor(activeEditingTextarea, compressedDataUrl);
        UI.showNotification("Image attached.");
      } catch (err) {
        console.error("Image compression error:", err);
        UI.showNotification("Failed to attach image.");
      }
      globalImageInput.value = "";
    });
  }

  // Image upload click inside timeline card edit mode delegation
  timelineFeed.addEventListener("click", (e) => {
    const imageUploadBtn = e.target.closest(".btn-card-image-upload");
    if (imageUploadBtn && reminisceUnlocked) {
      e.stopPropagation();
      const row = e.target.closest(".timeline-row");
      if (row) {
        activeEditingTextarea = row.querySelector(".card-edit-textarea");
        if (globalImageInput) globalImageInput.click();
      }
    }
  });

  // Global paste handler for images into textareas
  document.addEventListener("paste", async (e) => {
    const activeEl = document.activeElement;
    if (!activeEl || (!activeEl.classList.contains("edit-textarea") && activeEl.id !== "new-textarea")) return;

    const items = e.clipboardData?.items;
    if (!items) return;

    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf("image") !== -1) {
        e.preventDefault();
        const file = items[i].getAsFile();
        if (file) {
          try {
            const compressedDataUrl = await compressImage(file);
            insertImageTagAtCursor(activeEl, compressedDataUrl);
            UI.showNotification("Pasted image attached.");
          } catch (err) {
            console.error("Paste image error:", err);
            UI.showNotification("Failed to paste image.");
          }
        }
        break;
      }
    }
  });

  // Close context dropdowns and floating buttons when clicking outside
  window.addEventListener("click", (e) => {
    if (!e.target.matches(".btn-more")) {
      document.querySelectorAll(".context-menu").forEach(m => m.classList.remove("active"));
    }

    const sel = window.getSelection();
    const hasSelection = sel && !sel.isCollapsed && sel.toString().trim().length > 0;

    if (!hasSelection && !e.target.closest("#btn-floating-unredact") && !e.target.closest(".redacted-text") && !e.target.closest("#btn-floating-redact")) {
      hideFloatingRedact();
    }
  });

  // Click/tap on redacted secret element to show floating UNREDACT button
  timelineFeed.addEventListener("click", (e) => {
    const redactedEl = e.target.closest(".redacted-text");
    if (!redactedEl || !reminisceUnlocked) return;

    e.stopPropagation();
    if (window.getSelection) {
      window.getSelection().removeAllRanges();
    }

    const row = e.target.closest(".timeline-row");
    if (!row) return;

    const secretText = redactedEl.dataset.secret || redactedEl.textContent;
    const cardId = row.dataset.id;

    activeUnredactTarget = {
      cardId,
      secretText
    };

    const rect = redactedEl.getBoundingClientRect();
    const btnWidth = 160;
    let leftPos = rect.left + window.scrollX + (rect.width / 2) - (btnWidth / 2);
    leftPos = Math.max(10, Math.min(leftPos, window.innerWidth - btnWidth - 10));

    const isTouchMobile = ('ontouchstart' in window) || (window.innerWidth <= 768);
    let topPos;
    if (isTouchMobile || (rect.top - 50 < 10)) {
      topPos = rect.bottom + window.scrollY + 10;
    } else {
      topPos = rect.top + window.scrollY - 44;
    }

    if (btnFloatingRedact) btnFloatingRedact.style.display = "none";
    btnFloatingUnredact.style.left = `${leftPos}px`;
    btnFloatingUnredact.style.top = `${topPos}px`;
    btnFloatingUnredact.style.display = "block";
  });

  // Prominent Unlock Button Click (Triggers Google Auth popup directly)
  btnUnlock.addEventListener("click", async () => {
    if (auth) {
      try {
        const provider = new window.Firebase.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        const res = await window.Firebase.signInWithPopup(auth, provider);
        if (res.user) {
          const userEmail = (res.user.email || "").toLowerCase().trim();
          const configuredOwner = (ownerEmail || "").toLowerCase().trim();
          if (configuredOwner && userEmail !== configuredOwner) {
            await window.Firebase.signOut(auth);
            reminisceUnlocked = false;
            sessionStorage.removeItem("ej_reminisce_unlocked");
            UI.showAlert(`Access denied: '${res.user.email}' is not the authorized owner (${ownerEmail}).`, "ACCESS DENIED");
            applyModeUI();
            renderTimeline();
          } else {
            reminisceUnlocked = true;
            sessionStorage.setItem("ej_reminisce_unlocked", "true");
            applyModeUI();
            renderTimeline();
            await DB.fetchCloudSettings();
            await DB.fetchPrivateCloudEntries(() => {
              renderTimeline();
            });
            UI.showNotification("Journal unlocked.");
          }
        }
      } catch (err) {
        console.error("Sign-in failed:", err);
        if (err.code !== "auth/popup-closed-by-user") {
          UI.showAlert("Google Sign-In error: " + (err.message || err.code), "SIGN IN FAILED");
        }
      }
    } else {
      // Offline fallback login: simulate lock bypass
      reminisceUnlocked = true;
      sessionStorage.setItem("ej_reminisce_unlocked", "true");
      applyModeUI();
      renderTimeline();
      UI.showNotification("Journal unlocked (Offline mode).");
    }
  });

  // Persona Dial & Presets (Calibrated from 0% Period to 100% Period)
  const NON_CONVERSATIONAL_CLAUSE = `\n- CRITICAL ROLE BOUNDARY: You are a silent, non-conversational text editor/transcriber ONLY. NEVER speak to the user, offer sympathy, give unsolicited advice, recommend therapy, or add conversational preambles/postscripts. NEVER respond in the first person ("I am sorry...", "As an AI..."). Output ONLY the journal entry text itself.`;

  const PERSONA_PRESETS = {
    1: {
      label: "Step 1: Modern & Natural (0% AI Period Added)",
      desc: "Cleans up voice dictation, run-on sentences, and punctuation while preserving your exact original words, vocabulary, and phrasing 100% intact.",
      prompt: `You are a clear, modern text editor. Format the provided raw entry or speech dictation into clean, natural prose.\n\nStrict Rules:\n- Fix punctuation, run-on sentences, and speech dictation typos cleanly.\n- Respect and preserve all original words, phrasing, vocabulary, names, dates, numbers, facts, and image tags exactly as written by the author.\n- DO NOT add extra Victorian clichés or artificial period flourishes beyond what the author wrote.${NON_CONVERSATIONAL_CLAUSE}`
    },
    2: {
      label: "Step 2: Minimal Classical Tint (15% Period)",
      desc: "Very light touch of classical clarity. Plain, grounded, and sincere prose with zero archaic clichés or melodrama.",
      prompt: `You are a thoughtful editor providing a very subtle, minimal touch of classical clarity to a personal journal entry.\n\nStrict Rules:\n- Keep the prose direct, grounded, and unpretentious with only a whisper of classical dignity.\n- Preserve the author's original words, phrasing, facts, names, dates, and image tags.\n- Absolutely BAN silly theatrical Victorian clichés (NEVER use "alas", "methinks", "hark", "doth", "twas", "perchance", "hitherto", "my weary heart", "solace").${NON_CONVERSATIONAL_CLAUSE}`
    },
    3: {
      label: "Step 3: Grounded 19th-Century (50% Period)",
      desc: "Warm, understated 19th-century prose. Reflective, unpretentious, quiet dignity, zero melodrama.",
      prompt: `You are a thoughtful, observant 19th-century diarist writing in a private journal.\nRewrite the provided text into warm, understated 19th-century prose.\n\nStrict Rules:\n- Absolutely BAN all theatrical Victorian clichés and posturing (NEVER use "alas", "methinks", "hark", "doth", "twas", "perchance", "hitherto", "my weary heart", "solace").\n- Keep the tone sincere, unpretentious, and reflective with quiet dignity.\n- Preserve all original images, names, numbers, phrasing, and facts from the author's raw entry.${NON_CONVERSATIONAL_CLAUSE}`
    },
    4: {
      label: "Step 4: Formal 19th-Century (75% Period)",
      desc: "Formal 19th-century prose. Classical vocabulary, measured phrasing, traditional journal structure.",
      prompt: `You are a formal 19th-century chronicler keeping a private journal.\nRewrite the provided text into formal 19th-century prose with classical vocabulary and measured phrasing.\n\nStrict Rules:\n- Maintain a traditional period journal structure.\n- Avoid silly melodramatic clichés ("alas", "methinks").\n- Preserve all image attachments, dates, names, and factual details.${NON_CONVERSATIONAL_CLAUSE}`
    },
    5: {
      label: "Step 5: High Period Atmosphere (100% Period)",
      desc: "Immersive, highly atmospheric 19th-century prose with rich period vocabulary and traditional cadence.",
      prompt: `You are an atmospheric 19th-century writer keeping a deeply reflective journal.\nRewrite the provided text into immersive, rich 19th-century period prose.\n\nStrict Rules:\n- Use rich 19th-century vocabulary and atmospheric cadence while keeping prose coherent.\n- Preserve all images, facts, names, and original details.${NON_CONVERSATIONAL_CLAUSE}`
    }
  };

  const settingsPersonaSlider = document.getElementById("settings-persona-slider");
  const personaStepLabel = document.getElementById("persona-step-label");
  const personaStepDesc = document.getElementById("persona-step-desc");
  const btnRewriteLatest = document.getElementById("btn-rewrite-latest");
  const btnRewriteAll = document.getElementById("btn-rewrite-all");

  function updatePersonaSliderUI(stepVal) {
    const preset = PERSONA_PRESETS[stepVal] || PERSONA_PRESETS[2];
    if (personaStepLabel) personaStepLabel.textContent = preset.label;
    if (personaStepDesc) personaStepDesc.textContent = preset.desc;
    if (settingsSystemInstruction) settingsSystemInstruction.value = preset.prompt;
  }

  if (settingsPersonaSlider) {
    settingsPersonaSlider.addEventListener("input", (e) => {
      updatePersonaSliderUI(e.target.value);
    });
  }

  function loadSettingsIntoForm() {
    const settings = DB.getSettings();
    settingsSystemInstruction.value = settings.systemInstruction;
    settingsApiKey.value = settings.apiKey || "";
    settingsModel.value = settings.model || "gemini-2.5-flash";
    if (settingsPsychModel) {
      settingsPsychModel.value = settings.psychModel || "gemini-3.1-pro-preview";
    }
    if (settingsRetryDelay) {
      settingsRetryDelay.value = settings.annotationRetryDelay || 20;
    }
    
    let matchedStep = 2;
    for (let s = 1; s <= 5; s++) {
      if (settings.systemInstruction === PERSONA_PRESETS[s].prompt) {
        matchedStep = s;
        break;
      }
    }
    if (settingsPersonaSlider) settingsPersonaSlider.value = matchedStep;
    if (personaStepLabel) personaStepLabel.textContent = PERSONA_PRESETS[matchedStep].label;
    if (personaStepDesc) personaStepDesc.textContent = PERSONA_PRESETS[matchedStep].desc;
  }

  // ✨ REWRITE LATEST ENTRY
  if (btnRewriteLatest) {
    btnRewriteLatest.addEventListener("click", async () => {
      const entries = DB.getPrivateEntries();
      if (!entries || entries.length === 0) {
        UI.showNotification("No entries available to rewrite.");
        return;
      }

      const settings = DB.getSettings();
      settings.systemInstruction = settingsSystemInstruction.value.trim();
      settings.apiKey = settingsApiKey.value.trim();
      settings.model = settingsModel.value;
      DB.saveSettings(settings);
      await DB.saveCloudSettings(settings);

      const latestEntry = entries[0];
      btnRewriteLatest.disabled = true;
      btnRewriteLatest.textContent = "✨ REWRITING...";

      try {
        const rewritten = await AIEngine.rewrite(latestEntry.rawContent);
        await DB.saveEntry(latestEntry, latestEntry.rawContent, rewritten);
        renderTimeline();
        UI.showNotification("Latest entry successfully rewritten!");
      } catch (err) {
        console.error("Rewrite latest error:", err);
        UI.showNotification(err.message || "Rewrite failed.");
      } finally {
        btnRewriteLatest.disabled = false;
        btnRewriteLatest.textContent = "✨ REWRITE LATEST";
      }
    });
  }

  // 🔄 REWRITE ALL ENTRIES (Sequential 1-by-1 with 1.5s delay)
  if (btnRewriteAll) {
    btnRewriteAll.addEventListener("click", async () => {
      const entries = DB.getPrivateEntries();
      if (!entries || entries.length === 0) {
        UI.showNotification("No entries available to rewrite.");
        return;
      }

      const confirmed = await UI.showConfirm(`Rewrite all ${entries.length} entry reflections using your current persona dial? Each entry will process sequentially.`);
      if (!confirmed) return;

      const settings = DB.getSettings();
      settings.systemInstruction = settingsSystemInstruction.value.trim();
      settings.apiKey = settingsApiKey.value.trim();
      settings.model = settingsModel.value;
      DB.saveSettings(settings);
      await DB.saveCloudSettings(settings);

      btnRewriteAll.disabled = true;
      if (btnRewriteLatest) btnRewriteLatest.disabled = true;

      let successCount = 0;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        btnRewriteAll.textContent = `🔄 REWRITING ${i + 1}/${entries.length}...`;
        
        try {
          const rewritten = await AIEngine.rewrite(entry.rawContent);
          await DB.saveEntry(entry, entry.rawContent, rewritten);
          successCount++;
          renderTimeline();
        } catch (err) {
          console.warn(`Failed to rewrite entry ${entry.id}:`, err);
        }

        if (i < entries.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      }

      btnRewriteAll.disabled = false;
      if (btnRewriteLatest) btnRewriteLatest.disabled = false;
      btnRewriteAll.textContent = "🔄 REWRITE ALL";

      UI.showNotification(`Completed: ${successCount} of ${entries.length} reflections updated with new persona!`);
    });
  }

  // Log out button action
  btnSignOut.addEventListener("click", async () => {
    if (auth) {
      await window.Firebase.signOut(auth);
    } else {
      reminisceUnlocked = false;
      sessionStorage.removeItem("ej_reminisce_unlocked");
      applyModeUI();
      renderTimeline();
    }
    modalSettings.style.display = "none";
  });

  // Open Settings Modal (only accessible when unlocked)
  btnSettings.addEventListener("click", () => {
    if (reminisceUnlocked) {
      loadSettingsIntoForm();
      modalSettings.style.display = "flex";
    }
  });

  // Close Settings Modal
  btnCloseSettings.addEventListener("click", () => {
    modalSettings.style.display = "none";
  });

  // Settings form submit (Save prompt template)
  settingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const settings = DB.getSettings();
    
    settings.systemInstruction = settingsSystemInstruction.value.trim();
    settings.apiKey = settingsApiKey.value.trim();
    settings.model = settingsModel.value;
    if (settingsPsychModel) {
      settings.psychModel = settingsPsychModel.value;
    }
    if (settingsRetryDelay) {
      settings.annotationRetryDelay = Math.max(5, parseInt(settingsRetryDelay.value || 20, 10));
    }

    DB.saveSettings(settings);
    await DB.saveCloudSettings(settings);
    
    modalSettings.style.display = "none";
    UI.showNotification("Configurations successfully updated.");
  });

  // Export Journal Backup (.json)
  if (btnExportBackup) {
    btnExportBackup.addEventListener("click", () => {
      DB.exportBackupJson();
      UI.showNotification("Journal backup downloaded successfully.");
    });
  }

  // Import / Restore Journal Backup (.json)
  if (btnImportBackupTrigger && backupFileInput) {
    btnImportBackupTrigger.addEventListener("click", () => {
      backupFileInput.value = "";
      backupFileInput.click();
    });

    backupFileInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;

      const confirmed = await UI.showConfirm(`Restore entries from "${file.name}"? This will safely merge all entries from the backup into your journal.`);
      if (!confirmed) return;

      try {
        const count = await DB.importBackupJson(file);
        renderTimeline();
        UI.showNotification(`Restored ${count} reflections from backup!`);
      } catch (err) {
        console.error("Backup restoration failed:", err);
        UI.showAlert(`Could not restore backup file.\n\nReason: ${err.message}`, "RESTORE FAILED");
      }
    });
  }

  // Discard / Delete specific note
  async function deletePsychAnnotation(entryId, noteId) {
    const privateEntries = DB.getPrivateEntries();
    const entry = privateEntries.find(e => canonicalId(e.id) === canonicalId(entryId));
    if (!entry || !entry.psychAnnotations) return;

    entry.psychAnnotations = entry.psychAnnotations.filter(n => n.id !== noteId);
    entry.updatedAt = new Date().toISOString();
    await DB.saveEntry(entry, entry.rawContent, entry.victorianContent, false);
    PsychEngine.updateCardDOM(entry);
    UI.showNotification("Note permanently discarded.");
  }

  // Toggle Annotations View Button (Pure Visibility Toggle - Zero Tokens)
  if (btnToggleAnnotations) {
    btnToggleAnnotations.addEventListener("click", () => {
      const isShown = document.body.classList.toggle("show-annotations");
      btnToggleAnnotations.classList.toggle("active", isShown);
      localStorage.setItem("ej_show_annotations", isShown ? "true" : "false");
      if (isShown) {
        UI.showNotification("Notes displayed.");
      } else {
        UI.showNotification("Notes hidden.");
      }
    });
  }

  // Modal Elements for Annotate Options & Delete All Annotations
  const modalAnnotateOptions = document.getElementById("modal-annotate-options");
  const btnCloseAnnotateOptions = document.getElementById("btn-close-annotate-options");
  const btnCancelAnnotateOptions = document.getElementById("btn-cancel-annotate-options");
  const btnAnnotateNext = document.getElementById("btn-annotate-next");
  const btnAnnotateAll = document.getElementById("btn-annotate-all");

  const btnDeleteAllAnnotations = document.getElementById("btn-delete-all-annotations");
  const modalDeleteAnnotations = document.getElementById("modal-delete-annotations");
  const btnCloseDeleteAnnotations = document.getElementById("btn-close-delete-annotations");
  const btnCancelDeleteAnnotations = document.getElementById("btn-cancel-delete-annotations");
  const inputConfirmDeleteAnnotations = document.getElementById("input-confirm-delete-annotations");
  const btnExecuteDeleteAnnotations = document.getElementById("btn-execute-delete-annotations");

  // Open Annotate Choice Dialog (Next / All / Cancel)
  if (btnSyncAnnotations && modalAnnotateOptions) {
    btnSyncAnnotations.addEventListener("click", () => {
      if (PsychEngine.isSyncing) return;
      modalAnnotateOptions.style.display = "flex";
    });
  }

  if (btnCloseAnnotateOptions) {
    btnCloseAnnotateOptions.addEventListener("click", () => {
      modalAnnotateOptions.style.display = "none";
    });
  }
  if (btnCancelAnnotateOptions) {
    btnCancelAnnotateOptions.addEventListener("click", () => {
      modalAnnotateOptions.style.display = "none";
    });
  }

  // Annotate Next (Single Oldest Unannotated Entry)
  if (btnAnnotateNext) {
    btnAnnotateNext.addEventListener("click", async () => {
      modalAnnotateOptions.style.display = "none";
      await PsychEngine.annotateNext();
    });
  }

  // Annotate All (Chronological Batch)
  if (btnAnnotateAll) {
    btnAnnotateAll.addEventListener("click", async () => {
      modalAnnotateOptions.style.display = "none";
      if (PsychEngine.isSyncing) return;
      
      UI.showNotification("Reviewing timeline reflections...");
      if (btnSyncAnnotations) {
        btnSyncAnnotations.classList.add("active");
        btnSyncAnnotations.disabled = true;
      }

      if (!document.body.classList.contains("show-annotations")) {
        document.body.classList.add("show-annotations");
        if (btnToggleAnnotations) btnToggleAnnotations.classList.add("active");
        localStorage.setItem("ej_show_annotations", "true");
      }

      try {
        await PsychEngine.autoSync();
      } catch (err) {
        console.error("Sync error:", err);
      } finally {
        if (btnSyncAnnotations) {
          btnSyncAnnotations.classList.remove("active");
          btnSyncAnnotations.disabled = false;
        }
      }
    });
  }

  // Open Delete All Annotations Confirmation Modal
  if (btnDeleteAllAnnotations && modalDeleteAnnotations) {
    btnDeleteAllAnnotations.addEventListener("click", () => {
      inputConfirmDeleteAnnotations.value = "";
      btnExecuteDeleteAnnotations.disabled = true;
      modalDeleteAnnotations.style.display = "flex";
      setTimeout(() => inputConfirmDeleteAnnotations.focus(), 100);
    });
  }

  if (btnCloseDeleteAnnotations) {
    btnCloseDeleteAnnotations.addEventListener("click", () => {
      modalDeleteAnnotations.style.display = "none";
    });
  }
  if (btnCancelDeleteAnnotations) {
    btnCancelDeleteAnnotations.addEventListener("click", () => {
      modalDeleteAnnotations.style.display = "none";
    });
  }

  // Require typing exact confirmation text: "delete all annotations"
  if (inputConfirmDeleteAnnotations && btnExecuteDeleteAnnotations) {
    inputConfirmDeleteAnnotations.addEventListener("input", () => {
      const isMatch = inputConfirmDeleteAnnotations.value.trim().toLowerCase() === "delete all annotations";
      btnExecuteDeleteAnnotations.disabled = !isMatch;
    });
  }

  // Execute Deletion of All Annotations across all entries
  if (btnExecuteDeleteAnnotations) {
    btnExecuteDeleteAnnotations.addEventListener("click", async () => {
      btnExecuteDeleteAnnotations.disabled = true;
      btnExecuteDeleteAnnotations.textContent = "DELETING...";

      try {
        const privateEntries = DB.getPrivateEntries();
        for (const entry of privateEntries) {
          entry.psychAnnotations = [];
          await DB.saveEntry(entry, entry.rawContent, entry.victorianContent);
        }

        modalDeleteAnnotations.style.display = "none";
        modalSettings.style.display = "none";
        renderTimeline();
        UI.showNotification("All annotations have been deleted.");
      } catch (err) {
        console.error("Delete all annotations failed:", err);
        UI.showAlert("Failed to delete annotations: " + err.message, "DELETE ERROR");
      } finally {
        btnExecuteDeleteAnnotations.disabled = false;
        btnExecuteDeleteAnnotations.textContent = "DELETE ALL";
      }
    });
  }

  // Event delegation for psychologist notes (Edit, Save, Cancel, Discard)
  document.addEventListener("click", async (e) => {
    // 1. Discard / Delete Note
    const deleteBtn = e.target.closest(".btn-delete-note");
    if (deleteBtn && reminisceUnlocked) {
      e.stopPropagation();
      const entryId = deleteBtn.dataset.entryId;
      const noteId = deleteBtn.dataset.noteId;
      if (entryId && noteId) {
        deletePsychAnnotation(entryId, noteId);
      }
      return;
    }

    // 2. Click Edit Button on Note
    const editBtn = e.target.closest(".btn-edit-note");
    if (editBtn && reminisceUnlocked) {
      e.stopPropagation();
      const entryId = editBtn.dataset.entryId;
      const noteId = editBtn.dataset.noteId;
      const noteItem = editBtn.closest(".psych-note-item");
      if (noteItem && entryId && noteId) {
        openNoteEditor(noteItem, entryId, noteId);
      }
      return;
    }

    // 3. Cancel Note Edit
    const cancelBtn = e.target.closest(".btn-note-cancel");
    if (cancelBtn && reminisceUnlocked) {
      e.stopPropagation();
      const entryId = canonicalId(cancelBtn.dataset.entryId);
      const privateEntries = DB.getPrivateEntries();
      const entry = privateEntries.find(ent => canonicalId(ent.id) === entryId);
      if (entry) {
        PsychEngine.updateCardDOM(entry);
      }
      return;
    }

    // 4. Save Note Edit
    const saveBtn = e.target.closest(".btn-note-save");
    if (saveBtn && reminisceUnlocked) {
      e.stopPropagation();
      const entryId = canonicalId(saveBtn.dataset.entryId);
      const noteId = saveBtn.dataset.noteId;
      const noteItem = saveBtn.closest(".psych-note-item");
      if (!noteItem) return;

      const textarea = noteItem.querySelector(".psych-note-textarea");
      if (!textarea) return;
      const updatedText = textarea.value.trim();
      if (!updatedText) {
        UI.showNotification("Note cannot be empty.");
        return;
      }

      const privateEntries = DB.getPrivateEntries();
      const entry = privateEntries.find(ent => canonicalId(ent.id) === entryId);
      if (!entry || !entry.psychAnnotations) return;

      const noteObj = entry.psychAnnotations.find(n => n.id === noteId);
      if (noteObj) {
        noteObj.note = updatedText;
        await DB.saveEntry(entry, entry.rawContent, entry.victorianContent);
        PsychEngine.updateCardDOM(entry);
        UI.showNotification("Observation note updated.");
      }
      return;
    }
  });

  // CBT Advices Modal & Action Handlers
  const btnOpenCbtAdvices = document.getElementById("btn-open-cbt-advices");
  const modalCbtAdvices = document.getElementById("modal-cbt-advices");
  const btnCloseCbtAdvices = document.getElementById("btn-close-cbt-advices");
  const btnDismissCbtAdvices = document.getElementById("btn-dismiss-cbt-advices");
  const btnGenerateCbtAdvice = document.getElementById("btn-generate-cbt-advice");
  const cbtGenerationLoading = document.getElementById("cbt-generation-loading");

  if (btnOpenCbtAdvices && modalCbtAdvices) {
    btnOpenCbtAdvices.addEventListener("click", () => {
      CBTEngine.renderAdvicesList();
      modalCbtAdvices.style.display = "flex";
    });
  }

  if (btnCloseCbtAdvices && modalCbtAdvices) {
    btnCloseCbtAdvices.addEventListener("click", () => {
      modalCbtAdvices.style.display = "none";
    });
  }

  if (btnDismissCbtAdvices && modalCbtAdvices) {
    btnDismissCbtAdvices.addEventListener("click", () => {
      modalCbtAdvices.style.display = "none";
    });
  }

  if (btnGenerateCbtAdvice) {
    btnGenerateCbtAdvice.addEventListener("click", async () => {
      if (CBTEngine.isGenerating) return;

      CBTEngine.isGenerating = true;
      btnGenerateCbtAdvice.disabled = true;
      if (cbtGenerationLoading) cbtGenerationLoading.style.display = "flex";

      try {
        await CBTEngine.generateAdvice();
        CBTEngine.renderAdvicesList();
        UI.showNotification("✦ New CBT consultation advice formulated!");
      } catch (err) {
        console.error("CBT advice generation error:", err);
        UI.showAlert("Failed to generate CBT advice: " + (err.message || err), "CONSULTATION ERROR");
      } finally {
        CBTEngine.isGenerating = false;
        btnGenerateCbtAdvice.disabled = false;
        if (cbtGenerationLoading) cbtGenerationLoading.style.display = "none";
      }
    });
  }

  // Event delegation for CBT advice card actions (Delete, Edit, Save, Cancel)
  document.addEventListener("click", async (e) => {
    // 1. Delete CBT Advice Card
    const deleteBtn = e.target.closest(".btn-cbt-delete");
    if (deleteBtn && reminisceUnlocked) {
      e.stopPropagation();
      const adviceId = deleteBtn.dataset.adviceId;
      if (adviceId) {
        await DB.deleteCbtAdvice(adviceId);
        CBTEngine.renderAdvicesList();
        UI.showNotification("Advice session deleted.");
      }
      return;
    }

    // 2. Edit CBT Advice Card
    const editBtn = e.target.closest(".btn-cbt-edit");
    if (editBtn && reminisceUnlocked) {
      e.stopPropagation();
      const adviceId = editBtn.dataset.adviceId;
      const cardEl = editBtn.closest(".cbt-advice-card");
      if (cardEl && adviceId) {
        CBTEngine.openAdviceEditor(cardEl, adviceId);
      }
      return;
    }

    // 3. Cancel CBT Advice Edit
    const cancelBtn = e.target.closest(".btn-cbt-cancel");
    if (cancelBtn && reminisceUnlocked) {
      e.stopPropagation();
      CBTEngine.renderAdvicesList();
      return;
    }

    // 4. Save CBT Advice Edit
    const saveBtn = e.target.closest(".btn-cbt-save");
    if (saveBtn && reminisceUnlocked) {
      e.stopPropagation();
      const adviceId = saveBtn.dataset.adviceId;
      const cardEl = saveBtn.closest(".cbt-advice-card");
      if (!cardEl || !adviceId) return;

      const textarea = cardEl.querySelector(".cbt-advice-textarea");
      if (!textarea) return;

      const updatedText = textarea.value.trim();
      if (!updatedText) {
        UI.showNotification("Advice content cannot be empty.");
        return;
      }

      await DB.updateCbtAdvice(adviceId, updatedText);
      CBTEngine.renderAdvicesList();
      UI.showNotification("✦ CBT advice updated.");
      return;
    }
  });

  // Batch Annotation Control (Pause / Resume)
  const btnBatchPause = document.getElementById("btn-batch-pause");
  if (btnBatchPause) {
    btnBatchPause.addEventListener("click", () => {
      if (PsychEngine.isSyncing) {
        PsychEngine.pauseQueue();
      } else {
        const queueState = PsychEngine.getQueueState();
        if (queueState) {
          queueState.isRunning = true;
          PsychEngine.saveQueueState(queueState);
          PsychEngine.resumeQueue();
        } else {
          PsychEngine.autoSync();
        }
      }
    });
  }

  function setupEventListeners() {}

  init();
});
