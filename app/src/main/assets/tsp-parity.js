/**
 * Offline-asset helpers aligned with the current web app.
 * Blank fax and address line 2 are null (the fax CHECK rejects '').
 * Organization reads name columns; notes come from org_private_fields.
 * Shop customers are created with create_shop_customer_org (10-arg, then 8-arg).
 */
(function (root) {
    var FAX_MAX = 50;
    var LINE2_MAX = 200;
    var PHONE_SHAPE = /^[0-9+().\-\s]+(\s*(x|ext\.?)\s*\d{1,6})?$/i;
    var EQUIPMENT_TYPES = [
        'laser', 'lithotriptor', 'c_arm', 'anesthesia', 'beds', 'defibrillator',
        'endoscope', 'infusion_pump', 'patient_monitor', 'sterile_processing',
        'ultrasound', 'ventilator'
    ];
    var FAX_MESSAGE = 'Fax must look like a phone number (7–20 digits).';

    function text(value) {
        return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    }

    function faxError(value) {
        var raw = text(value);
        if (!raw) return null;
        if (raw.length > FAX_MAX) return FAX_MESSAGE;
        var digits = raw.replace(/\D/g, '').length;
        if (digits < 7 || digits > 20 || !PHONE_SHAPE.test(raw)) return FAX_MESSAGE;
        return null;
    }

    function normalizeFax(value) {
        var err = faxError(value);
        if (err) throw new Error(err);
        var raw = text(value);
        return raw ? raw.slice(0, FAX_MAX) : null;
    }

    function normalizeLine2(value) {
        var raw = text(value);
        if (!raw) return null;
        if (raw.length > LINE2_MAX) throw new Error('Address line 2 is too long (max 200 characters).');
        return raw;
    }

    function equipmentTypeOrNull(value) {
        var v = String(value || '').trim().toLowerCase();
        return EQUIPMENT_TYPES.indexOf(v) >= 0 ? v : null;
    }

    function missingExtendedShopRpc(error) {
        var message = String((error && error.message) || '');
        var code = String((error && error.code) || '');
        if (!/create_shop_customer_org/i.test(message)) return false;
        return code === 'PGRST202' || code === '42883' || /could not find the function|does not exist/i.test(message);
    }

    function missingColumn(error, name) {
        var message = String((error && error.message) || '');
        if (!name) return /column|schema cache|does not exist|PGRST204/i.test(message);
        return new RegExp(name, 'i').test(message) && /column|schema cache|does not exist|PGRST204/i.test(message);
    }

    async function serviceOrgId(client) {
        var userRes = await client.auth.getUser();
        var user = userRes && userRes.data && userRes.data.user;
        if (!user) throw new Error('Please log in first.');
        var profile = await client.from('user_profiles').select('organization_id').eq('id', user.id).maybeSingle();
        var id = profile && profile.data && profile.data.organization_id;
        if (id == null || id === '') throw new Error('Your organization is not loaded yet.');
        return id;
    }

    async function createShopCustomerOrg(client, opts) {
        opts = opts || {};
        var serviceOrg = opts.serviceOrgId;
        if (serviceOrg == null || serviceOrg === '') serviceOrg = await serviceOrgId(client);
        var name = text(opts.name);
        if (!name) throw new Error('Customer name is required.');
        if (name.length > 200) throw new Error('Customer name is too long (max 200 characters).');
        var args = {
            p_service_org: Number(serviceOrg),
            p_name: name,
            p_address: text(opts.address) || null,
            p_city: text(opts.city) || null,
            p_state: text(opts.state) || null,
            p_phone: text(opts.phone) || null,
            p_fax: normalizeFax(opts.fax),
            p_address_line2: normalizeLine2(opts.addressLine2),
            p_laser_models: text(opts.laserModels) || null,
            p_facility_type: text(opts.facilityType) || 'Clinic'
        };
        var res = await client.rpc('create_shop_customer_org', args);
        if (res.error && missingExtendedShopRpc(res.error)) {
            var legacy = {
                p_service_org: args.p_service_org,
                p_name: args.p_name,
                p_address: args.p_address,
                p_city: args.p_city,
                p_state: args.p_state,
                p_phone: args.p_phone,
                p_laser_models: args.p_laser_models,
                p_facility_type: args.p_facility_type
            };
            res = await client.rpc('create_shop_customer_org', legacy);
        }
        if (res.error) throw new Error(res.error.message || 'Failed to add customer');
        var id = Number(res.data);
        if (!isFinite(id) || id <= 0) throw new Error('Failed to add customer');
        var details = {};
        if (text(opts.email)) details.email = text(opts.email);
        if (text(opts.website)) details.website = text(opts.website);
        if (text(opts.bizType)) details.biz_type = text(opts.bizType);
        if (text(opts.zip)) details.zip = text(opts.zip);
        if (Object.keys(details).length) {
            var upd = await client.from('organizations').update(details).eq('id', id);
            if (upd.error) {
                var slim = {};
                Object.keys(details).forEach(function (key) {
                    if (!missingColumn(upd.error, key)) slim[key] = details[key];
                });
                if (Object.keys(slim).length && Object.keys(slim).length < Object.keys(details).length) {
                    await client.from('organizations').update(slim).eq('id', id);
                }
            }
        }
        return id;
    }

    async function loadOrgPrivateFields(client, orgId) {
        var id = Number(orgId);
        if (!isFinite(id) || id <= 0) return null;
        try {
            var res = await client.rpc('org_private_fields', { p_org_id: id });
            if (res.error || !res.data || typeof res.data !== 'object') return null;
            return {
                tax_id: typeof res.data.tax_id === 'string' ? res.data.tax_id : null,
                notes: typeof res.data.notes === 'string' ? res.data.notes : null
            };
        } catch (e) {
            return null;
        }
    }

    function notesPatch(baseline, nextNotes) {
        if (!baseline) return {};
        var before = text(baseline.notes) || null;
        var after = text(nextNotes) || null;
        if (before === after) return {};
        var out = { notes: after };
        if (after === null) out.clear_notes = true;
        return out;
    }

    var ORG_LIST = 'id, name, address, address_line2, city, state, zip, phone, fax, email, website, is_active, logo_url, biz_type, specialties, supported_brands, facility_type, laser_models, type, contact_name';
    var ORG_LIST_LEGACY = 'id, name, address, city, state, zip, phone, email, website, is_active, logo_url, biz_type, specialties, supported_brands, facility_type, laser_models, type, contact_name';

    async function selectOrgs(client, ids) {
        if (!ids || !ids.length) return [];
        var rows = [];
        for (var i = 0; i < ids.length; i += 200) {
            var chunk = ids.slice(i, i + 200);
            var res = await client.from('organizations').select(ORG_LIST).in('id', chunk);
            if (res.error && /fax|address_line2/i.test(res.error.message || '')) {
                res = await client.from('organizations').select(ORG_LIST_LEGACY).in('id', chunk);
            }
            if (res.error) throw res.error;
            rows = rows.concat(res.data || []);
        }
        return rows;
    }

    async function linkedCustomerIds(client, serviceOrgId) {
        var res = await client
            .from('organization_customers')
            .select('customer_organization_id')
            .eq('service_organization_id', serviceOrgId);
        if (res.error) throw res.error;
        var seen = {};
        var ids = [];
        (res.data || []).forEach(function (row) {
            var id = row.customer_organization_id;
            if (id == null || seen[id]) return;
            seen[id] = true;
            ids.push(id);
        });
        return ids;
    }

    function docNumber(row) {
        var data = row && (row.invoice_data != null ? row.invoice_data : row.estimate_data);
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch (e) { data = {}; }
        }
        data = data || {};
        return (row && (row.invoice_number || row.estimate_number)) || data.invoice_number || data.estimate_number || data.invNumber || '';
    }

    function listingStoredUrl(supabaseUrl, path) {
        var raw = String(path || '').trim();
        if (!raw) return '';
        if (/^https?:\/\//i.test(raw) || raw.indexOf('/storage/v1/') >= 0) return raw;
        return String(supabaseUrl || '').replace(/\/$/, '') + '/storage/v1/object/public/marketplace-images/' + raw.replace(/^\/+/, '');
    }

    async function signStorageUrls(client, urls) {
        var items = (urls || []).filter(Boolean).map(function (url) { return { url: url, width: 480 }; });
        if (!items.length) return {};
        var origin = 'https://repairplanet.net';
        try {
            if (location.protocol === 'https:' || location.protocol === 'http:') origin = location.origin;
        } catch (e) {}
        var token = '';
        try {
            var session = await client.auth.getSession();
            token = session && session.data && session.data.session && session.data.session.access_token || '';
        } catch (e) {}
        var headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        var res = await fetch(origin + '/api/storage/signed-urls', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ items: items.slice(0, 80) })
        });
        var json = await res.json().catch(function () { return {}; });
        var map = {};
        (json.results || []).forEach(function (row) {
            if (row && row.url && row.signedUrl) map[row.url] = row.signedUrl;
        });
        return map;
    }

    async function inspectImage(file, maxBytes) {
        var cap = Number(maxBytes);
        if (!isFinite(cap) || cap <= 0) cap = 5 * 1024 * 1024;
        if (!file) return { ok: false, error: 'Choose a photo.' };
        if (file.size > cap) return { ok: false, error: 'Photo must be ' + (cap / (1024 * 1024)) + ' MB or smaller.' };
        var native = null;
        try {
            if (root.Android && typeof root.Android.tspInspectImage === 'function') {
                var head = await file.slice(0, 16).arrayBuffer();
                var bytes = Array.prototype.slice.call(new Uint8Array(head));
                var raw = root.Android.tspInspectImage(JSON.stringify({ size: file.size, bytes: bytes, type: file.type || '' }));
                native = typeof raw === 'string' ? JSON.parse(raw) : raw;
            }
        } catch (e) { native = null; }
        if (native && native.ok && native.contentType && native.ext) return native;
        if (native && native.ok === false && native.error) return native;
        var buf = await file.slice(0, 16).arrayBuffer();
        var b = new Uint8Array(buf);
        var contentType = '';
        var ext = '';
        if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
            contentType = 'image/png'; ext = 'png';
        } else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
            contentType = 'image/jpeg'; ext = 'jpg';
        } else if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
            contentType = 'image/webp'; ext = 'webp';
        }
        if (!contentType) return { ok: false, error: 'Use a PNG, JPEG, or WebP photo.' };
        return { ok: true, contentType: contentType, ext: ext };
    }

    async function uploadOwned(client, bucket, primary, legacy, file, contentType) {
        var opts = { upsert: true, contentType: contentType || undefined };
        var first = await client.storage.from(bucket).upload(primary, file, opts);
        if (!first.error) return { path: primary, error: null };
        if (legacy && legacy !== primary) {
            var second = await client.storage.from(bucket).upload(legacy, file, opts);
            if (!second.error) return { path: legacy, error: null };
        }
        return { path: primary, error: first.error };
    }

    async function detectSrTemplates(client) {
        try {
            var res = await client.from('sr_template_sections').select('id').limit(1);
            if (!res || !res.error) return true;
            var m = String(res.error.code || '') + ' ' + String(res.error.message || '');
            if (/PGRST205|42P01|sr_template_sections|schema cache|does not exist/i.test(m)) return false;
            return null;
        } catch (e) {
            return null;
        }
    }

    function api() {
        return {
            faxError: faxError,
            normalizeFax: normalizeFax,
            normalizeLine2: normalizeLine2,
            equipmentTypeOrNull: equipmentTypeOrNull,
            EQUIPMENT_TYPES: EQUIPMENT_TYPES,
            serviceOrgId: serviceOrgId,
            createShopCustomerOrg: createShopCustomerOrg,
            loadOrgPrivateFields: loadOrgPrivateFields,
            notesPatch: notesPatch,
            ORG_LIST: ORG_LIST,
            ORG_LIST_LEGACY: ORG_LIST_LEGACY,
            selectOrgs: selectOrgs,
            linkedCustomerIds: linkedCustomerIds,
            docNumber: docNumber,
            listingStoredUrl: listingStoredUrl,
            signStorageUrls: signStorageUrls,
            inspectImage: inspectImage,
            uploadOwned: uploadOwned,
            detectSrTemplates: detectSrTemplates,
            missingColumn: missingColumn
        };
    }

    var exported = api();
    root.tspFaxError = exported.faxError;
    root.tspNormalizeFax = exported.normalizeFax;
    root.tspNormalizeLine2 = exported.normalizeLine2;
    root.tspEquipmentTypeOrNull = exported.equipmentTypeOrNull;
    root.tspServiceOrgId = exported.serviceOrgId;
    root.tspCreateShopCustomerOrg = exported.createShopCustomerOrg;
    root.tspLoadOrgPrivateFields = exported.loadOrgPrivateFields;
    root.tspNotesPatch = exported.notesPatch;
    root.tspSelectOrgs = exported.selectOrgs;
    root.tspLinkedCustomerIds = exported.linkedCustomerIds;
    root.tspDocNumber = exported.docNumber;
    root.tspListingStoredUrl = exported.listingStoredUrl;
    root.tspSignStorageUrls = exported.signStorageUrls;
    root.tspInspectImage = exported.inspectImage;
    root.tspUploadOwned = exported.uploadOwned;
    root.tspDetectSrTemplates = exported.detectSrTemplates;
    root.tspMissingColumn = exported.missingColumn;
    root.TSP_ORG_LIST = exported.ORG_LIST;
    if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof window !== 'undefined' ? window : globalThis);
