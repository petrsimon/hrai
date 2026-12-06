import React from 'react';
import {fireEvent, screen, waitFor} from '@testing-library/react';

import {HraiAuthForm} from '../../../src/lib/hrai-session-hoc.jsx';
import {renderWithIntl} from '../../helpers/intl-helpers.jsx';

const LOCAL = {passwordLogin: true, registration: 'open', oidc: null};
const PUBLIC = {passwordLogin: false, registration: 'invite', oidc: {label: 'Pocket ID'}};

describe('HraiAuthForm', () => {
    afterEach(() => {
        delete global.fetch;
    });

    test('keeps the password form on a local server', () => {
        renderWithIntl(<HraiAuthForm
            authOptions={LOCAL}
            onSuccess={jest.fn()}
        />);
        expect(screen.getByLabelText('Password')).toBeTruthy();
        expect(screen.queryByRole('link', {name: /Pocket ID/})).toBeNull();
        expect(screen.getByRole('button', {name: 'Create a profile'})).toBeTruthy();
    });

    test('offers only the provider sign-in when password sign-in is off', () => {
        renderWithIntl(<HraiAuthForm
            authOptions={PUBLIC}
            onSuccess={jest.fn()}
        />);
        const link = screen.getByRole('link', {name: 'Sign in with Pocket ID'});
        expect(link.getAttribute('href')).toMatch(/\/api\/auth\/oidc\/start$/);
        expect(screen.queryByLabelText('Password')).toBeNull();
        expect(screen.queryByRole('button', {name: 'Create a profile'})).toBeNull();
        expect(screen.queryByRole('button', {name: 'I forgot my password'})).toBeNull();
    });

    test('sends the invite code when registration needs one', async () => {
        global.fetch = jest.fn(() => Promise.resolve({
            ok: true,
            json: () => Promise.resolve({username: 'ema'})
        }));
        const onSuccess = jest.fn();
        renderWithIntl(
            <HraiAuthForm
                defaultRegistering
                authOptions={{passwordLogin: true, registration: 'invite', oidc: null}}
                onSuccess={onSuccess}
            />
        );
        fireEvent.change(screen.getByLabelText('Invite code'), {target: {value: 'abc123'}});
        fireEvent.change(screen.getByLabelText('Username'), {target: {value: 'ema'}});
        fireEvent.change(screen.getByLabelText('Password'), {target: {value: 'dlouhéheslo'}});
        fireEvent.click(screen.getByRole('button', {name: 'Create profile'}));
        await waitFor(() => expect(onSuccess).toHaveBeenCalled());
        expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toMatchObject({invite: 'abc123', username: 'ema'});
    });

    test('offers no registration when the server has closed it', () => {
        renderWithIntl(
            <HraiAuthForm
                authOptions={{passwordLogin: true, registration: 'closed', oidc: null}}
                onSuccess={jest.fn()}
            />
        );
        expect(screen.queryByRole('button', {name: 'Create a profile'})).toBeNull();
    });

    test('explains a sign-in the provider turned away', () => {
        renderWithIntl(<HraiAuthForm
            authOptions={PUBLIC}
            loginError="not_allowed"
            onSuccess={jest.fn()}
        />);
        expect(screen.getByRole('alert').textContent).toMatch(/not allowed to use HRAI/);
    });
});
