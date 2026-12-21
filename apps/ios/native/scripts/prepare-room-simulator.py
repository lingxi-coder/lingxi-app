"""Run only against an isolated, freshly generated project. XcodeGen restores it."""
from pathlib import Path
from xml.etree import ElementTree

project = Path(__file__).resolve().parents[1] / 'LingxiCode.xcodeproj'
file = project / 'project.pbxproj'
text = file.read_text()
flag = 'SWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG;'
if flag not in text and 'LINGXI_ROOM_FIXTURE' not in text:
    raise SystemExit('Missing simulator debug configuration')
file.write_text(text.replace(flag, 'SWIFT_ACTIVE_COMPILATION_CONDITIONS = "DEBUG LINGXI_ROOM_FIXTURE";'))
schemes = project / 'xcshareddata/xcschemes'
scheme = ElementTree.parse(schemes / 'LingxiCode.xcscheme')
for section in ['BuildActionEntries', 'Testables']:
    parent = scheme.find('.//' + section)
    for target in list(parent):
        if target.find('BuildableReference').get('BlueprintName') == 'LingxiCodeTests':
            parent.remove(target)
scheme.write(schemes / 'RoomSimulator.xcscheme', encoding='UTF-8', xml_declaration=True)
