'use strict';

const COLUMNS = ['ID', 'Group', 'State', 'RSSI', 'Mode', 'Submode', 'Provider Name', 'Model', 'Firmware', 'IMEI', 'IMSI', 'Number'];

function parseDongleDevicesOutput(output, astDbMappings = {}, configuredDongles = {}) {
    const lines = output.trim().split('\n');
    const header = lines[0];
    const indices = COLUMNS.map(name => header.indexOf(name));
    const devices = [];

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim() || line.startsWith('-----') || line.includes('ID')) continue;
        const row = {};
        for (let i = 0; i < COLUMNS.length; i++) {
            const start = indices[i];
            row[COLUMNS[i]] = start >= 0 ? line.substring(start, indices[i + 1] ?? line.length).trim() : '';
        }
        if (!row.ID.startsWith('dongle')) continue;

        const configured = configuredDongles[row.ID];
        // An IMSI's prefix cannot identify a transposed IMEI. Only move a
        // value corroborated by the IMEI configured for this exact slot.
        if ((!row.IMEI || row.IMEI === '-' || row.IMEI === 'Unknown') &&
            /^\d{15}$/.test(row.IMSI) && row.IMSI === configured?.imei) {
            row.IMEI = row.IMSI;
            row.IMSI = '';
        }

        const parsedState = row.State.toLowerCase();
        if (parsedState.includes('not init')) row.State = 'Not Initialized';
        else if (parsedState.includes('not connec')) row.State = 'Not Connected';

        if (/not[ _]connec|not init|not reg|not respond/.test(parsedState)) {
            row.Number = 'Unknown';
        } else {
            const mapped = (row.IMSI && astDbMappings[row.IMSI]) || (row.IMEI && astDbMappings[row.IMEI]) || astDbMappings[row.ID];
            row.Number = mapped || (!row.Number || row.Number === '-' || row.Number === 'None' ? 'Unknown' : row.Number);
        }
        if (configured) {
            row.audio = configured.audio || '';
            row.data = configured.data || '';
        }
        devices.push(row);
    }
    return devices;
}

module.exports = { parseDongleDevicesOutput };
