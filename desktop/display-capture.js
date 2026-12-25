'use strict';

function installDisplayCapture({ session, desktopCapturer, dialog, getWindow = () => null, logger = console }) {
    if (!session || !desktopCapturer || !dialog) throw new Error('Display capture requires session, desktopCapturer and dialog');

    const handler = async (request, callback) => {
        let answered = false;
        const reply = (value) => {
            if (answered) return;
            answered = true;
            callback(value);
        };
        try {
            const sources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: { width: 0, height: 0 }
            });
            if (!sources.length) return reply(null);

            const options = {
                type: 'question',
                title: 'Share a screen with Remmin',
                message: 'Choose the screen Remmin may record',
                detail: request.audioRequested
                    ? 'PC audio will also be requested. Availability depends on your operating system.'
                    : 'No PC audio will be included.',
                buttons: [...sources.map((source, index) => source.name || `Screen ${index + 1}`), 'Cancel'],
                defaultId: 0,
                cancelId: sources.length
            };
            const window = getWindow();
            const { response } = window
                ? await dialog.showMessageBox(window, options)
                : await dialog.showMessageBox(options);
            if (response < 0 || response >= sources.length) return reply(null);

            const grant = { video: sources[response] };
            if (request.audioRequested) grant.audio = 'loopback';
            reply(grant);
        } catch (error) {
            if (logger && logger.warn) logger.warn(`Display capture failed: ${error.message}`);
            reply(null);
        }
    };

    session.setDisplayMediaRequestHandler(handler, { useSystemPicker: true });
    return handler;
}

module.exports = { installDisplayCapture };
