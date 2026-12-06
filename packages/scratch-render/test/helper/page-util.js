/* global VirtualMachine, ScratchStorage, ScratchSVGRenderer */
/* eslint-env browser */

// Wait for all SVG skins to be loaded.
// TODO: this is extremely janky and should be removed once vm.loadProject waits for SVG skins to load
// https://github.com/LLK/scratch-render/issues/563
//
// loadProject resolves once each SVG skin has its size and image source; the skin becomes drawable only when
// its image's load handler sets `_svgImageLoaded`. An SVG with a zero dimension is drawn empty and never sets
// it. SVG skins are recognized by their image because class names are minified in the built bundle, and
// `_allSkins` has holes where skins were destroyed.
window.waitForSVGSkinLoad = renderer => new Promise(resolve => {
    const isLoading = skin => Boolean(skin && skin._svgImage) && !skin._svgImageLoaded &&
        skin._size[0] > 0 && skin._size[1] > 0;

    const interval = setInterval(() => {
        if (!renderer._allSkins.some(isLoading)) {
            clearInterval(interval);
            resolve();
        }
    }, 1);
});

window.loadFileInputIntoVM = (fileInput, vm, render) => {
    const reader = new FileReader();
    return new Promise(resolve => {
        reader.onload = () => {
            vm.start();
            vm.loadProject(reader.result)
                .then(() => window.waitForSVGSkinLoad(render))
                .then(() => {
                    resolve();
                });
        };
        reader.readAsArrayBuffer(fileInput.files[0]);
    });
};

window.initVM = render => {
    const vm = new VirtualMachine();
    const storage = new ScratchStorage.ScratchStorage();

    vm.attachStorage(storage);
    vm.attachRenderer(render);
    vm.attachV2SVGAdapter(ScratchSVGRenderer.V2SVGAdapter);
    vm.attachV2BitmapAdapter(new ScratchSVGRenderer.BitmapAdapter());

    return vm;
};
